"""
Training script for the Stage 1 Cursor Dynamics model.

Differential privacy is ON by default (config `privacy.enable_dp`). With DP:
  * each step uses Poisson-sampled batches, per-example gradient clipping and Gaussian noise
    (privacy/dp_sgd), and the Renyi-DP accountant tracks epsilon;
  * the noise multiplier is calibrated so the planned number of steps lands on the target epsilon;
  * training stops rather than exceed the budget;
  * `privacy_report.json` and every checkpoint record the guarantee that was actually achieved.

The privacy unit is one TRAJECTORY. If one person contributes many trajectories, the guarantee is
per trajectory, not per person. Validation-set loss is used to pick the "best" checkpoint and is not
covered by the accountant (it spends budget on the validation data, not the training data).

Run with --no-dp for a non-private baseline; checkpoints are then marked `dp: false`.
"""

import argparse
import dataclasses
import json
import logging
import math
import sys
from pathlib import Path

import torch
import yaml

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent.parent))

from model import CursorConfig, CursorDataset, CursorDynamicsModel, CursorTokenizer  # noqa: E402
from privacy.dp_sgd.accountant import get_noise_multiplier  # noqa: E402
from privacy.dp_sgd.trainer import DPConfig, DPSGDTrainer, PrivacyBudgetExceeded, poisson_batch_indices  # noqa: E402

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("train")


# ----------------------------------------------------------------------------- config / data

def load_config(path):
    with open(path) as f:
        return yaml.safe_load(f)


def build_model_config(cfg: dict, lr_override=None) -> CursorConfig:
    """Config lives under model.architecture (older flat layout under `model` still works)."""
    model_section = cfg.get("model", {})
    arch = dict(model_section.get("architecture", model_section))
    physics = arch.pop("physics_constraints", {})
    training = cfg.get("training", {})
    allowed = {f.name for f in dataclasses.fields(CursorConfig)}
    kwargs = {k: v for k, v in arch.items() if k in allowed}
    kwargs["learning_rate"] = lr_override or training.get("lr", 3e-4)
    kwargs["weight_decay"] = training.get("weight_decay", 0.1)
    kwargs["gradient_checkpointing"] = training.get("gradient_checkpointing", True)
    kwargs["max_velocity"] = physics.get("max_velocity", 5000)
    kwargs["max_acceleration"] = physics.get("max_acceleration", 50000)
    kwargs["jerk_penalty_weight"] = physics.get("jerk_penalty_weight", 0.1)
    return CursorConfig(**kwargs)


def load_trajectories(data_dir: Path, split: str):
    path = data_dir / f"{split}.jsonl"
    if not path.exists():
        logger.warning("Data file not found: %s", path)
        return []
    out = []
    with open(path) as f:
        for line in f:
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    logger.info("Loaded %d trajectories from %s", len(out), split)
    return out


def make_lr_lambda(total_steps: int, warmup_steps: int, min_lr_ratio: float):
    warmup = max(1, min(warmup_steps, total_steps // 10))
    decay_start = int(total_steps * 0.9)

    def fn(step):
        if step < warmup:
            return (step + 1) / warmup
        if step < decay_start:
            return 1.0
        frac = (step - decay_start) / max(1, total_steps - decay_start)
        return max(min_lr_ratio, 1.0 - frac * (1.0 - min_lr_ratio))
    return fn


def loss_total(model, config):
    return lambda outputs, targets: model.compute_loss(outputs, targets, config)["total"]


@torch.no_grad()
def validate(model, dataset, config, device, batch_size):
    if len(dataset) == 0:
        return None
    model.eval()
    total, n = 0.0, 0
    for start in range(0, len(dataset), batch_size):
        batch = torch.stack([dataset[i] for i in range(start, min(start + batch_size, len(dataset)))]).to(device)
        d = model.compute_loss(model(batch, use_checkpoint=False), batch, config)
        total += d["total"].item() * batch.shape[0]
        n += batch.shape[0]
    return total / n


# ----------------------------------------------------------------------------- training

def train_private(model, config, train_ds, val_ds, cfg, args, device, out_dir, privacy_cfg):
    n = len(train_ds)
    q = min(1.0, args.batch_size / n)
    steps_per_epoch = max(1, round(1 / q))
    total_steps = steps_per_epoch * args.epochs

    sigma = privacy_cfg.get("noise_multiplier")
    if sigma is None:
        sigma = get_noise_multiplier(privacy_cfg["epsilon"], privacy_cfg["delta"], q, total_steps)
        logger.info("Calibrated noise multiplier sigma=%.3f for epsilon=%.2f over %d steps (q=%.4f)",
                    sigma, privacy_cfg["epsilon"], total_steps, q)

    dp_cfg = DPConfig(epsilon=privacy_cfg["epsilon"], delta=privacy_cfg["delta"],
                      max_grad_norm=privacy_cfg["max_grad_norm"], noise_multiplier=sigma,
                      expected_batch_size=args.batch_size, lr=config.learning_rate,
                      physical_batch_size=privacy_cfg.get("physical_batch_size", 8))
    training = cfg.get("training", {})
    optimizer = torch.optim.AdamW(model.parameters(), lr=config.learning_rate, weight_decay=config.weight_decay,
                                  betas=tuple(training.get("betas", [0.9, 0.95])), eps=training.get("eps", 1e-8))
    scheduler = torch.optim.lr_scheduler.LambdaLR(
        optimizer, make_lr_lambda(total_steps, training.get("warmup_steps", 2000), training.get("min_lr_ratio", 0.1)))
    trainer = DPSGDTrainer(model, loss_total(model, config), dp_cfg, dataset_size=n, optimizer=optimizer)

    history, stopped_early, best_val = [], False, math.inf
    for epoch in range(args.epochs):
        for _ in range(steps_per_epoch):
            idx = poisson_batch_indices(n, q)
            if len(idx):
                batch = torch.stack([train_ds[int(i)] for i in idx]).to(device)
            else:
                batch = torch.zeros(0, train_ds[0].shape[0], 11, dtype=torch.long, device=device)
            try:
                budget = trainer.train_step(batch, batch)
            except PrivacyBudgetExceeded as e:
                logger.warning("Stopping: %s", e)
                stopped_early = True
                break
            scheduler.step()
        budget = trainer.get_privacy_budget()
        val = validate(model, val_ds, config, device, args.batch_size)
        history.append({"epoch": epoch + 1, "epsilon": budget["epsilon"], "val_loss": val})
        logger.info("epoch %d/%d  epsilon=%.3f/%.2f  val_loss=%s", epoch + 1, args.epochs, budget["epsilon"],
                    privacy_cfg["epsilon"], f"{val:.4f}" if val is not None else "n/a")
        if val is not None and val < best_val:
            best_val = val
            save(out_dir / "best_model.pt", model, cfg, epoch, privacy=privacy_record(trainer, privacy_cfg, n, q, args))
        if stopped_early:
            break

    record = privacy_record(trainer, privacy_cfg, n, q, args)
    record["stopped_early_on_budget"] = stopped_early
    return record, history


def privacy_record(trainer, privacy_cfg, n, q, args):
    b = trainer.get_privacy_budget()
    return {
        "dp": True, "epsilon_spent": b["epsilon"], "target_epsilon": privacy_cfg["epsilon"],
        "delta": privacy_cfg["delta"], "noise_multiplier": b["noise_multiplier"],
        "max_grad_norm": privacy_cfg["max_grad_norm"], "sample_rate": q, "steps": b["steps"],
        "dataset_size": n, "expected_batch_size": args.batch_size, "privacy_unit": "trajectory",
        "sampling": "poisson", "accountant": "rdp_sampled_gaussian",
        "caveat": "validation loss used for checkpoint selection is not accounted for",
    }


def train_non_private(model, config, train_ds, val_ds, cfg, args, device, out_dir):
    logger.warning("Training WITHOUT differential privacy (--no-dp). Checkpoints are marked dp=false.")
    training = cfg.get("training", {})
    optimizer = torch.optim.AdamW(model.parameters(), lr=config.learning_rate, weight_decay=config.weight_decay,
                                  betas=tuple(training.get("betas", [0.9, 0.95])), eps=training.get("eps", 1e-8))
    steps_per_epoch = max(1, math.ceil(len(train_ds) / args.batch_size))
    scheduler = torch.optim.lr_scheduler.LambdaLR(optimizer, make_lr_lambda(
        steps_per_epoch * args.epochs, training.get("warmup_steps", 2000), training.get("min_lr_ratio", 0.1)))
    history, best_val = [], math.inf
    for epoch in range(args.epochs):
        model.train()
        perm = torch.randperm(len(train_ds))
        total = 0.0
        for start in range(0, len(train_ds), args.batch_size):
            batch = torch.stack([train_ds[int(i)] for i in perm[start:start + args.batch_size]]).to(device)
            loss = model.compute_loss(model(batch, use_checkpoint=config.gradient_checkpointing), batch, config)["total"]
            optimizer.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), training.get("gradient_clipping", 1.0))
            optimizer.step()
            scheduler.step()
            total += loss.item()
        val = validate(model, val_ds, config, device, args.batch_size)
        history.append({"epoch": epoch + 1, "train_loss": total / steps_per_epoch, "val_loss": val})
        logger.info("epoch %d/%d  train_loss=%.4f  val_loss=%s", epoch + 1, args.epochs, total / steps_per_epoch,
                    f"{val:.4f}" if val is not None else "n/a")
        if val is not None and val < best_val:
            best_val = val
            save(out_dir / "best_model.pt", model, cfg, epoch, privacy={"dp": False})
    return {"dp": False}, history


def save(path, model, cfg, epoch, privacy):
    torch.save({"epoch": epoch, "model_state": model.state_dict(), "config": cfg, "privacy": privacy}, path)


# ----------------------------------------------------------------------------- entry point

def run_training(args) -> dict:
    cfg = load_config(args.config)
    config = build_model_config(cfg, args.lr)
    device = torch.device("cuda" if torch.cuda.is_available() and not args.cpu else "cpu")
    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(args.seed)

    privacy_cfg = dict(cfg.get("privacy", {}))
    use_dp = privacy_cfg.get("enable_dp", True) and not args.no_dp
    for key, val in (("epsilon", args.epsilon), ("delta", args.delta), ("max_grad_norm", args.max_grad_norm),
                     ("noise_multiplier", args.noise_multiplier)):
        if val is not None:
            privacy_cfg[key] = val
    privacy_cfg.setdefault("epsilon", 3.0); privacy_cfg.setdefault("delta", 1e-5)
    privacy_cfg.setdefault("max_grad_norm", 1.0)

    model = CursorDynamicsModel(config).to(device)
    logger.info("Model parameters: %s", f"{sum(p.numel() for p in model.parameters()):,}")

    data_dir = Path(args.data_dir)
    ctx = cfg.get("training", {}).get("sequence_length", 2048)
    tokenizer = CursorTokenizer(config)
    train_ds = CursorDataset(load_trajectories(data_dir, "train"), tokenizer, context_length=ctx)
    val_ds = CursorDataset(load_trajectories(data_dir, "val"), tokenizer, context_length=ctx)
    if len(train_ds) == 0:
        raise SystemExit("No usable training trajectories found")

    if use_dp:
        record, history = train_private(model, config, train_ds, val_ds, cfg, args, device, out_dir, privacy_cfg)
    else:
        record, history = train_non_private(model, config, train_ds, val_ds, cfg, args, device, out_dir)

    save(out_dir / "final_model.pt", model, cfg, args.epochs, privacy=record)
    (out_dir / "privacy_report.json").write_text(json.dumps({"privacy": record, "history": history}, indent=2))
    logger.info("Done. Privacy: %s", json.dumps({k: record[k] for k in ("dp", "epsilon_spent") if k in record}))
    return {"privacy": record, "history": history}


def parse_args(argv=None):
    p = argparse.ArgumentParser(description="Train Stage 1 Cursor Dynamics Model")
    p.add_argument("--config", default=str(HERE / "config.yaml"))
    p.add_argument("--data-dir", required=True)
    p.add_argument("--output-dir", default="checkpoints")
    p.add_argument("--epochs", type=int, default=10)
    p.add_argument("--batch-size", type=int, default=32, help="expected batch size (DP: Poisson mean)")
    p.add_argument("--lr", type=float, default=None)
    p.add_argument("--seed", type=int, default=0)
    p.add_argument("--cpu", action="store_true")
    p.add_argument("--no-dp", action="store_true", help="train WITHOUT differential privacy (marks checkpoints dp=false)")
    p.add_argument("--epsilon", type=float, default=None)
    p.add_argument("--delta", type=float, default=None)
    p.add_argument("--max-grad-norm", type=float, default=None)
    p.add_argument("--noise-multiplier", type=float, default=None, help="override calibration (epsilon then follows from it)")
    return p.parse_args(argv)


if __name__ == "__main__":
    run_training(parse_args())
