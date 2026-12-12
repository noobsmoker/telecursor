"""End-to-end tests for Stage 1 training with DP-SGD wired in (tiny synthetic model and data)."""
import json
import math

import pytest
import torch

import train as train_mod  # models/stage1_cursor_dynamics/train.py (path set in conftest)

TINY_CONFIG = """
model:
  architecture:
    d_model: 32
    n_layers: 1
    n_heads: 2
    d_ff: 64
    dropout: 0.0
    max_seq_len: 32
    position_bins: 64
    velocity_bins: 16
    acceleration_bins: 16
training:
  lr: 1.0e-3
  warmup_steps: 2
  sequence_length: 32
  gradient_checkpointing: false
privacy:
  enable_dp: true
  epsilon: 8.0
  delta: 1.0e-5
  max_grad_norm: 1.0
  noise_multiplier: null
  physical_batch_size: 4
"""


def _trajectory(seed, n=30):
    g = torch.Generator().manual_seed(seed)
    xs = (torch.rand(n, generator=g) * 1800).tolist()
    ys = (torch.rand(n, generator=g) * 1000).tolist()
    return {"samples": [{"x": xs[i], "y": ys[i], "vx": (i % 7) * 40 - 100, "vy": (i % 5) * 30 - 60,
                         "ax": 100 * (i % 3) - 100, "ay": 50 * (i % 4) - 80, "button_state": i % 2}
                        for i in range(n)]}


@pytest.fixture()
def workdir(tmp_path):
    (tmp_path / "config.yaml").write_text(TINY_CONFIG)
    data = tmp_path / "data"; data.mkdir()
    for split, count in (("train", 40), ("val", 8)):
        with open(data / f"{split}.jsonl", "w") as f:
            for i in range(count):
                f.write(json.dumps(_trajectory(i + (1000 if split == "val" else 0))) + "\n")
    return tmp_path


def run(workdir, *extra):
    args = train_mod.parse_args(["--config", str(workdir / "config.yaml"), "--data-dir", str(workdir / "data"),
                                 "--output-dir", str(workdir / "out"), "--epochs", "2", "--batch-size", "8",
                                 "--cpu", *extra])
    return train_mod.run_training(args)


def test_dp_run_lands_on_target_epsilon_and_records_guarantee(workdir):
    result = run(workdir)
    p = result["privacy"]
    assert p["dp"] is True and p["privacy_unit"] == "trajectory" and p["sampling"] == "poisson"
    # sigma is calibrated so the planned steps use (almost exactly) the whole budget, never more
    assert 0.9 * 8.0 <= p["epsilon_spent"] <= 8.0
    assert p["stopped_early_on_budget"] is False
    ck = torch.load(workdir / "out" / "final_model.pt", weights_only=False)
    assert ck["privacy"]["dp"] is True and ck["privacy"]["epsilon_spent"] == p["epsilon_spent"]
    report = json.loads((workdir / "out" / "privacy_report.json").read_text())
    assert report["privacy"]["epsilon_spent"] == p["epsilon_spent"]
    assert all(math.isfinite(h["val_loss"]) for h in report["history"])


def test_training_stops_instead_of_exceeding_budget(workdir):
    # A fixed, small noise multiplier burns budget quickly; the run must stop before exceeding epsilon.
    result = run(workdir, "--epsilon", "1.0", "--noise-multiplier", "0.5", "--epochs", "6")
    p = result["privacy"]
    assert p["stopped_early_on_budget"] is True
    assert p["epsilon_spent"] <= 1.0


def test_no_dp_is_marked_non_private(workdir):
    result = run(workdir, "--no-dp")
    assert result["privacy"] == {"dp": False}
    ck = torch.load(workdir / "out" / "final_model.pt", weights_only=False)
    assert ck["privacy"] == {"dp": False}


def test_unreachable_epsilon_is_rejected_up_front(workdir):
    with pytest.raises(ValueError, match="unreachable"):
        run(workdir, "--epsilon", "0.001", "--epochs", "50")


def test_dp_training_changes_the_weights(workdir):
    torch.manual_seed(0)
    cfg = train_mod.build_model_config(train_mod.load_config(workdir / "config.yaml"))
    from model import CursorDynamicsModel
    before = CursorDynamicsModel(cfg).state_dict()["x_head.weight"].clone()
    run(workdir)
    after = torch.load(workdir / "out" / "final_model.pt", weights_only=False)["model_state"]["x_head.weight"]
    assert not torch.allclose(before, after)
