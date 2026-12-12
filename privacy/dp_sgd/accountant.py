"""
Rényi-DP accountant for the Sampled Gaussian Mechanism (DP-SGD).

Implements the exact integer-order RDP bound of Mironov, Talwar & Zhang (2019),
"Rényi Differential Privacy of the Sampled Gaussian Mechanism", with the tighter
RDP -> (epsilon, delta) conversion of Balle et al. (2020).

Assumes Poisson subsampling: each example joins each batch independently with
probability q. Shuffled fixed-size batches are *not* covered by this analysis.
"""

import math
from typing import Dict, Iterable, List, Optional, Tuple

DEFAULT_ORDERS: Tuple[int, ...] = tuple(range(2, 65)) + (96, 128, 192, 256, 384, 512)


def _log_add(a: float, b: float) -> float:
    if a == -math.inf:
        return b
    if b == -math.inf:
        return a
    hi, lo = (a, b) if a > b else (b, a)
    return hi + math.log1p(math.exp(lo - hi))


def _log_binom(n: int, k: int) -> float:
    return math.lgamma(n + 1) - math.lgamma(k + 1) - math.lgamma(n - k + 1)


def rdp_sampled_gaussian(q: float, sigma: float, alpha: int) -> float:
    """RDP of one step of the sampled Gaussian mechanism at integer order alpha >= 2."""
    if not (0.0 <= q <= 1.0):
        raise ValueError("sample rate q must be in [0, 1]")
    if sigma <= 0:
        raise ValueError("noise multiplier sigma must be positive")
    if q == 0:
        return 0.0
    if q == 1.0:
        return alpha / (2.0 * sigma ** 2)

    log_a = -math.inf
    for i in range(alpha + 1):
        term = (_log_binom(alpha, i) + i * math.log(q) + (alpha - i) * math.log1p(-q)
                + (i * i - i) / (2.0 * sigma ** 2))
        log_a = _log_add(log_a, term)
    return log_a / (alpha - 1)


def eps_from_rdp(orders: Iterable[int], rdp: Iterable[float], delta: float) -> Tuple[float, int]:
    """Convert accumulated RDP to the smallest (epsilon, delta)-DP epsilon; returns (eps, best_order)."""
    if not (0.0 < delta < 1.0):
        raise ValueError("delta must be in (0, 1)")
    best, best_order = math.inf, 0
    for a, r in zip(orders, rdp):
        if a <= 1:
            continue
        eps = r + math.log((a - 1) / a) - (math.log(delta) + math.log(a)) / (a - 1)
        if eps < best:
            best, best_order = eps, a
    return max(best, 0.0), best_order


class RDPAccountant:
    """Accumulates RDP over DP-SGD steps and reports epsilon for a fixed delta."""

    def __init__(self, delta: float = 1e-5, orders: Optional[Iterable[int]] = None):
        self.delta = delta
        self.orders: List[int] = list(orders or DEFAULT_ORDERS)
        self.rdp: List[float] = [0.0] * len(self.orders)
        self.steps = 0
        self._cache: Dict[Tuple[float, float], List[float]] = {}

    def step(self, noise_multiplier: float, sample_rate: float, num_steps: int = 1) -> None:
        key = (sample_rate, noise_multiplier)
        per_step = self._cache.get(key)
        if per_step is None:
            per_step = [rdp_sampled_gaussian(sample_rate, noise_multiplier, a) for a in self.orders]
            self._cache[key] = per_step
        self.rdp = [r + num_steps * p for r, p in zip(self.rdp, per_step)]
        self.steps += num_steps

    def get_epsilon(self, delta: Optional[float] = None) -> float:
        return eps_from_rdp(self.orders, self.rdp, delta or self.delta)[0]

    def peek_epsilon(self, noise_multiplier: float, sample_rate: float) -> float:
        """Epsilon that *would* result after one more step (does not mutate state)."""
        per_step = [rdp_sampled_gaussian(sample_rate, noise_multiplier, a) for a in self.orders]
        return eps_from_rdp(self.orders, [r + p for r, p in zip(self.rdp, per_step)], self.delta)[0]

    def state_dict(self) -> Dict:
        return {"delta": self.delta, "orders": self.orders, "rdp": self.rdp, "steps": self.steps}

    def load_state_dict(self, state: Dict) -> None:
        self.delta, self.orders, self.rdp, self.steps = state["delta"], list(state["orders"]), list(state["rdp"]), state["steps"]


def get_noise_multiplier(target_epsilon: float, delta: float, sample_rate: float, steps: int,
                         orders: Optional[Iterable[int]] = None, tolerance: float = 1e-3) -> float:
    """Smallest noise multiplier (to `tolerance`) whose `steps` DP-SGD steps stay within target_epsilon."""
    def eps_for(sigma: float) -> float:
        acc = RDPAccountant(delta, orders)
        acc.step(sigma, sample_rate, steps)
        return acc.get_epsilon()

    lo, hi = 0.3, 64.0
    if eps_for(hi) > target_epsilon:
        raise ValueError(
            f"epsilon={target_epsilon} is unreachable in {steps} steps at sample rate {sample_rate:.4g}; "
            "lower the number of steps or the sample rate, or raise epsilon")
    while hi - lo > tolerance:
        mid = (lo + hi) / 2
        if eps_for(mid) > target_epsilon:
            lo = mid
        else:
            hi = mid
    return hi
