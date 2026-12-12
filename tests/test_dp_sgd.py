"""Tests for the DP-SGD accountant and trainer (privacy/dp_sgd)."""
import math

import pytest
import torch
import torch.nn as nn

from privacy.dp_sgd.accountant import RDPAccountant, rdp_sampled_gaussian
from privacy.dp_sgd.trainer import DPConfig, DPSGDTrainer, PrivacyBudgetExceeded, poisson_batch_indices


def test_accountant_matches_reference_value():
    # Reference computed with Opacus' RDP analysis (same orders, improved conversion):
    # q=256/60000, sigma=1.1, 60 epochs, delta=1e-5  ->  eps = 2.5970
    a = RDPAccountant(1e-5)
    a.step(1.1, 256 / 60000, num_steps=int(60 * 60000 / 256))
    assert a.get_epsilon() == pytest.approx(2.5970, abs=2e-3)


def test_accountant_monotonic():
    def eps(sigma, steps, q=0.01):
        a = RDPAccountant(1e-5); a.step(sigma, q, steps); return a.get_epsilon()
    assert eps(1.0, 200) > eps(1.0, 100)      # more steps -> more privacy loss
    assert eps(2.0, 100) < eps(1.0, 100)      # more noise  -> less privacy loss
    assert eps(1.0, 100, q=0.05) > eps(1.0, 100, q=0.01)


def test_full_batch_equals_plain_gaussian_rdp():
    # q = 1 reduces to the Gaussian mechanism: RDP(alpha) = alpha / (2 sigma^2)
    assert rdp_sampled_gaussian(1.0, 2.0, 8) == pytest.approx(8 / 8.0)


def test_accountant_state_roundtrip():
    a = RDPAccountant(1e-5); a.step(1.0, 0.01, 50)
    b = RDPAccountant(1e-5); b.load_state_dict(a.state_dict())
    assert b.get_epsilon() == pytest.approx(a.get_epsilon())


def _toy():
    torch.manual_seed(0)
    model = nn.Linear(4, 1)
    x = torch.randn(64, 4)
    y = x.sum(1, keepdim=True)
    return model, x, y


def test_per_example_clipping_bounds_each_contribution():
    """With sigma=0 the update is the mean of clipped per-example gradients, so scaling one
    example's gradient up a million-fold must not change the update by more than C/B."""
    model, x, y = _toy()
    cfg = DPConfig(max_grad_norm=0.1, noise_multiplier=0.0, expected_batch_size=64, lr=1.0, epsilon=1e9)
    t = DPSGDTrainer(model, lambda o, t_: ((o - t_) ** 2).mean(), cfg, dataset_size=64)

    def update(xb, yb):
        before = [p.detach().clone() for p in model.parameters()]
        t.train_step(xb, yb)
        after = [p.detach().clone() for p in model.parameters()]
        with torch.no_grad():
            for p, b in zip(model.parameters(), before): p.copy_(b)   # restore
        return torch.cat([(a - b).flatten() for a, b in zip(after, before)])

    base = update(x, y)
    y2 = y.clone(); y2[0] += 1e6                      # one adversarial example
    attacked = update(x, y2)
    assert (attacked - base).norm() <= 2 * cfg.max_grad_norm / 64 + 1e-6


def test_descent_direction_reduces_loss():
    model, x, y = _toy()
    cfg = DPConfig(max_grad_norm=1.0, noise_multiplier=0.0, expected_batch_size=64, lr=0.1, epsilon=1e9)
    loss_fn = lambda o, t_: ((o - t_) ** 2).mean()
    t = DPSGDTrainer(model, loss_fn, cfg, dataset_size=64)
    before = loss_fn(model(x), y).item()
    for _ in range(50): t.train_step(x, y)
    assert loss_fn(model(x), y).item() < before


def test_stops_before_exceeding_budget():
    model, x, y = _toy()
    cfg = DPConfig(epsilon=1.0, noise_multiplier=1.0, expected_batch_size=32)
    t = DPSGDTrainer(model, lambda o, t_: ((o - t_) ** 2).mean(), cfg, dataset_size=64)
    with pytest.raises(PrivacyBudgetExceeded):
        for _ in range(10_000):
            t.train_step(x[:32], y[:32])
    assert t.get_privacy_budget()["epsilon"] <= cfg.epsilon


def test_poisson_sampling_rate():
    n, q = 20000, 0.05
    sizes = [len(poisson_batch_indices(n, q)) for _ in range(20)]
    assert abs(sum(sizes) / len(sizes) - n * q) < 0.1 * n * q
