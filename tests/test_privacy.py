"""Tests for the privacy mechanisms, budget tracking and audit helpers."""
import numpy as np
import pytest

from privacy.audit.report import KAnonymityVerifier
from privacy.modular.privacy_framework import (
    GaussianMechanism, LaplaceMechanism, PrivacyBudget, RandomizedResponse,
)

rng_seed = 1234


def test_laplace_noise_scale_and_budget():
    np.random.seed(rng_seed)
    m = LaplaceMechanism(sensitivity=2.0)
    out = m.apply(np.zeros(200_000), epsilon=1.0)
    # E|X| = scale = sensitivity / epsilon
    assert np.abs(out).mean() == pytest.approx(2.0, rel=0.03)
    assert abs(out.mean()) < 0.05
    assert m.get_privacy_spent() == 1.0


def test_laplace_smaller_epsilon_means_more_noise():
    np.random.seed(rng_seed)
    m = LaplaceMechanism(1.0)
    assert np.std(m.apply(np.zeros(50_000), 0.5)) > np.std(m.apply(np.zeros(50_000), 2.0))


def test_gaussian_sigma_matches_classical_formula():
    np.random.seed(rng_seed)
    m = GaussianMechanism(sensitivity=1.0, delta=1e-5)
    out = m.apply(np.zeros(200_000), epsilon=0.5)
    expected = np.sqrt(2 * np.log(1.25 / 1e-5)) / 0.5
    assert out.std() == pytest.approx(expected, rel=0.03)


def test_gaussian_rejects_epsilon_outside_valid_range():
    with pytest.raises(ValueError):
        GaussianMechanism().apply(np.zeros(3), epsilon=3.0)


@pytest.mark.parametrize("eps,d", [(1.0, 4), (2.0, 8)])
def test_randomized_response_satisfies_its_epsilon(eps, d):
    """Empirical privacy loss: max over outputs of P(out|a)/P(out|b) must not exceed e^eps."""
    np.random.seed(rng_seed)
    n = 400_000
    rr = RandomizedResponse(d)
    out_a = rr.apply(np.zeros(n, dtype=int), eps)
    out_b = rr.apply(np.ones(n, dtype=int), eps)
    pa = np.bincount(out_a, minlength=d) / n
    pb = np.bincount(out_b, minlength=d) / n
    assert (pa / pb).max() <= np.exp(eps) * 1.05
    assert pa[0] == pytest.approx(np.exp(eps) / (np.exp(eps) + d - 1), abs=0.01)


def test_budget_refuses_overspend():
    b = PrivacyBudget(total_epsilon=2.0)
    assert b.allocate(1.5, "position")
    assert not b.allocate(1.0, "velocity")
    assert b.get_remaining() == pytest.approx(0.5)
    assert len(b.get_summary()["transactions"]) == 1


def test_k_anonymity_fails_on_small_group_and_reports_it():
    data = [{"age": 25, "zip": "1"}] * 2 + [{"age": 30, "zip": "1"}] * 5
    ok, details = KAnonymityVerifier(k=5).verify(data, ["age", "zip"])
    assert not ok and details["min_group_size"] == 2
    assert details["violations"] and "2 < 5" in details["violations"][0]


def test_k_anonymity_passes():
    data = [{"age": 30, "zip": "1"}] * 6
    ok, _ = KAnonymityVerifier(k=5).verify(data, ["age", "zip"])
    assert ok
