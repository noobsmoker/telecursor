"""
DP-SGD trainer (Abadi et al., 2016) with real per-example clipping.

Guarantee: each step is a Sampled Gaussian Mechanism. For the reported epsilon to be valid:
  * batches must be drawn by Poisson sampling (use `poisson_batch_indices`), and
  * `dataset_size` must be the true number of *privacy units* (one user's data = one unit
    only if you clip/sample per user; this trainer treats each row as the unit).
Training raises `PrivacyBudgetExceeded` rather than overspend the budget.

Usage:
    trainer = DPSGDTrainer(model, loss_fn, DPConfig(epsilon=3.0), dataset_size=len(ds))
    idx = poisson_batch_indices(len(ds), trainer.sample_rate)
    trainer.train_step(inputs[idx], targets[idx])
"""

import logging
import math
from dataclasses import dataclass
from typing import Callable, Dict, Optional

import torch
import torch.nn as nn
from torch.func import functional_call, grad, vmap

try:  # works both as `privacy.dp_sgd.trainer` and when run from this directory
    from .accountant import RDPAccountant
except ImportError:  # pragma: no cover
    from accountant import RDPAccountant

logger = logging.getLogger(__name__)


class PrivacyBudgetExceeded(RuntimeError):
    """Raised when taking another step would exceed the target epsilon."""


@dataclass
class DPConfig:
    epsilon: float = 3.0           # target budget; training stops before exceeding it
    delta: float = 1e-5
    max_grad_norm: float = 1.0     # per-example clipping norm C
    noise_multiplier: float = 1.0  # sigma; noise std is sigma * C
    expected_batch_size: int = 256 # q = expected_batch_size / dataset_size
    lr: float = 1e-3
    physical_batch_size: int = 32  # per-example grads are computed this many at a time (memory only; no effect on privacy)


def poisson_batch_indices(n: int, sample_rate: float, generator: Optional[torch.Generator] = None) -> torch.Tensor:
    """Poisson subsampling: every example is included independently with probability q."""
    return torch.nonzero(torch.rand(n, generator=generator) < sample_rate).squeeze(-1)


class DPSGDTrainer:
    def __init__(self, model: nn.Module, loss_fn: Callable, config: DPConfig, dataset_size: int,
                 optimizer: Optional[torch.optim.Optimizer] = None):
        if dataset_size <= 0:
            raise ValueError("dataset_size must be positive")
        self.model, self.loss_fn, self.config = model, loss_fn, config
        self.dataset_size = dataset_size
        self.sample_rate = min(1.0, config.expected_batch_size / dataset_size)
        self.accountant = RDPAccountant(config.delta)
        self.optimizer = optimizer or torch.optim.SGD(model.parameters(), lr=config.lr)
        self.global_step = 0

    # ------------------------------------------------------------------ core
    def _per_sample_grads(self, inputs: torch.Tensor, targets: torch.Tensor) -> Dict[str, torch.Tensor]:
        params = {n: p.detach() for n, p in self.model.named_parameters()}
        buffers = {n: b.detach() for n, b in self.model.named_buffers()}

        def sample_loss(p, b, x, y):
            out = functional_call(self.model, (p, b), (x.unsqueeze(0),))
            return self.loss_fn(out, y.unsqueeze(0))

        return vmap(grad(sample_loss), in_dims=(None, None, 0, 0), randomness="different")(
            params, buffers, inputs, targets)

    def train_step(self, inputs: torch.Tensor, targets: torch.Tensor) -> Dict:
        cfg = self.config
        private = cfg.noise_multiplier > 0   # sigma = 0 is for tests only: no privacy, epsilon = inf
        if private and self.accountant.peek_epsilon(cfg.noise_multiplier, self.sample_rate) > cfg.epsilon:
            raise PrivacyBudgetExceeded(
                f"another step would exceed epsilon={cfg.epsilon} (spent {self.accountant.get_epsilon():.3f})")
        self.model.train()
        B = inputs.shape[0]
        summed = {n: torch.zeros_like(p) for n, p in self.model.named_parameters()}
        # An empty Poisson batch still consumes budget and still gets noise (loop body just doesn't run).
        for start in range(0, B, cfg.physical_batch_size):
            xb = inputs[start:start + cfg.physical_batch_size]
            yb = targets[start:start + cfg.physical_batch_size]
            g = self._per_sample_grads(xb, yb)
            b = xb.shape[0]
            norms = torch.sqrt(sum(v.reshape(b, -1).pow(2).sum(1) for v in g.values()))
            factor = (cfg.max_grad_norm / (norms + 1e-6)).clamp(max=1.0)
            for n, v in g.items():
                summed[n] += (v * factor.view(-1, *[1] * (v.dim() - 1))).sum(0)

        std = cfg.noise_multiplier * cfg.max_grad_norm
        for n, p in self.model.named_parameters():
            noisy = summed[n] + torch.randn_like(summed[n]) * std
            p.grad = noisy / cfg.expected_batch_size   # fixed denominator keeps sensitivity data-independent
        self.optimizer.step()      # standard descent direction
        self.optimizer.zero_grad(set_to_none=True)

        if private:
            self.accountant.step(cfg.noise_multiplier, self.sample_rate)
        else:
            logger.warning("noise_multiplier=0: this step is NOT differentially private")
        self.global_step += 1
        return self.get_privacy_budget()

    # ------------------------------------------------------------ reporting
    def get_privacy_budget(self) -> Dict:
        eps = self.accountant.get_epsilon() if self.config.noise_multiplier > 0 else math.inf
        return {"epsilon": eps, "target_epsilon": self.config.epsilon,
                "delta": self.config.delta, "steps": self.accountant.steps,
                "noise_multiplier": self.config.noise_multiplier, "sample_rate": self.sample_rate}

    def save_checkpoint(self, path: str) -> None:
        torch.save({"model": self.model.state_dict(), "optimizer": self.optimizer.state_dict(),
                    "global_step": self.global_step, "accountant": self.accountant.state_dict()}, path)

    def load_checkpoint(self, path: str) -> None:
        ck = torch.load(path, weights_only=False)
        self.model.load_state_dict(ck["model"])
        self.optimizer.load_state_dict(ck["optimizer"])
        self.global_step = ck["global_step"]
        self.accountant.load_state_dict(ck["accountant"])   # resuming keeps the budget already spent
