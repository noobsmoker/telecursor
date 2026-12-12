# Privacy

This document says what TeleCursor protects, what it does not, and what is only planned.
Every claim is tagged:

- **Implemented**: in the code and covered by a test or the end-to-end smoke test.
- **Partial**: exists but with a stated limit.
- **Not implemented**: a goal, not a property of the system today.

## What the extension collects

Only after you opt in on the settings page, and only on a tab where you switch tracking on:

| Collected | Form in the uploaded data |
|-----------|---------------------------|
| Cursor position over time | Independent Laplace noise on every x and y (scale about 0.67 px by default) |
| Velocity and acceleration | Recomputed from the *noisy* positions, so they reveal nothing the noisy path does not |
| Clicks, scrolls, hovers | Time, noisy position, and the element's tag, role and coarse category (button, link, input, ...) |
| Element geometry | Rounded to a 50 px grid |
| Page | Domain and path (the server stores a coarse domain category and a hash of the path) |
| Viewport and device type | As is |

Never collected: typed text, form values, page text, CSS selectors, element ids or classes, full URLs,
or anything from tabs where tracking is off. Raw (un-noised) coordinates stay in page memory and are
discarded when the session ends. **Implemented**, tested in `tests/extension.test.js` and
`scripts/e2e_smoke.js`.

## What the noise does and does not guarantee

**Partial.** The extension adds independent noise to each coordinate. That hides exact pixel positions.
It is **not** an end-to-end differential-privacy guarantee for a trajectory:

- Per-coordinate noise composes. A session of n points and m events releases 2(n+m) noisy
  coordinates, so the formal bound over the whole session is at most `epsilon x 2(n+m)` by basic
  composition. Each upload reports this as `epsilon_session_bound` and labels itself
  `guarantee: "per_coordinate_only"`, `local_dp_applied: false`.
- The default noise (sensitivity 2 px, epsilon 3) only protects against differences of about 2 px. It does
  not make a different path, or a different person's habits, indistinguishable.
- Movement patterns (speed, rhythm, pauses) are the research signal and are also a behavioural
  fingerprint. Noise at this scale does not remove that. Treat uploaded trajectories as pseudonymous
  behavioural data, not as anonymous data.

Making a whole trajectory differentially private at meaningful utility is an open problem for this
project. The formal guarantees below apply to **model training**, not to the raw uploads.

## Model training: DP-SGD

**Implemented** in `privacy/dp_sgd/`:

- Per-example gradient clipping (norm C) with Gaussian noise `sigma * C` added to the summed gradients,
  using `torch.func` per-example gradients.
- A Rényi-DP accountant for the sampled Gaussian mechanism (Mironov et al. 2019) with the Balle et al.
  2020 conversion. It matches Opacus's reference implementation (epsilon 2.5970 for q = 256/60000,
  sigma = 1.1, 60 epochs, delta = 1e-5; see `tests/test_dp_sgd.py`).
- Training stops with `PrivacyBudgetExceeded` before the target epsilon would be exceeded.
- A test shows one adversarial example cannot move an update by more than the clipping bound.

**Wired into Stage 1 training** (`models/stage1_cursor_dynamics/train.py`). DP is on by default
(`privacy.enable_dp` in `config.yaml`):

```
python models/stage1_cursor_dynamics/train.py --data-dir DATA --epochs 10 --batch-size 256     --epsilon 3.0 --delta 1e-5
```

- Batches are Poisson-sampled, and the noise multiplier is calibrated so the planned number of steps
  lands on the target epsilon (an end-to-end test checks it spends 90-100% of the budget, never more).
- Training stops with a warning if the budget would be exceeded.
- `privacy_report.json` and every checkpoint (`checkpoint["privacy"]`) record the epsilon actually spent,
  delta, sigma, clip norm, sample rate, steps and dataset size. A model trained with `--no-dp` is marked
  `dp: false`.

Conditions the reported epsilon depends on:

1. The privacy unit is one **trajectory**. If a person contributes many trajectories, the guarantee is
   per trajectory, not per person, unless data is grouped and clipped per person.
2. Validation loss is used to choose the "best" checkpoint. That spends privacy on the validation data and
   is not accounted for; keep the validation set separate and treat it as public-risk data.
3. Per-example gradients are memory-hungry. `privacy.physical_batch_size` trades memory for speed and has
   no effect on privacy; the full 12-layer, 768-wide model needs a large GPU or a smaller `physical_batch_size`.
4. Stage 2 and Stage 3 training scripts do not use DP-SGD yet. **Not implemented.**
5. **No model has been trained on real collected data yet.** The pipeline is verified on tiny synthetic
   data only; do not describe any released model as differentially private until a run on real data
   has produced a `privacy_report.json`.

An earlier version of this repository contained a DP-SGD implementation that clipped whole-batch
gradients, stepped in the wrong direction and reported an epsilon capped at the target. It provided no
guarantee and has been replaced.

## Server

| Property | Status |
|----------|--------|
| Ingestion requires `anonymization.user_consent` and rejects batches without it (HTTP 422) | **Implemented** |
| Input validation, body size limit, rate limiting, 100 trajectories per batch | **Implemented** |
| Reading or deleting stored trajectories requires `TELECURSOR_ADMIN_TOKEN`; the endpoints are disabled (503) if it is unset | **Implemented** |
| Delete removes samples, events and the trajectory row | **Implemented** |
| Per-session random id; no account, cookie or stable device id is sent | **Implemented** |
| Retention: trajectories older than 90 days are deleted by a database trigger | **Partial**: the purge only runs when a new trajectory is inserted, so an idle server keeps old rows until the next upload |
| Encryption at rest | **Not implemented** (use disk or volume encryption in deployment) |
| Key rotation, access-log retention policy | **Not implemented** |
| k-anonymity / l-diversity / t-closeness on released datasets | **Partial**: `privacy/audit/report.py` can verify k-anonymity, but it is not applied automatically to any release |
| Contributors can ask for deletion of data they already uploaded | **Not implemented**: sessions are unlinkable by design, so there is no way to find "my" data after upload. Until a deletion-receipt scheme exists, tell users that uploads cannot be recalled. |

Withdrawing consent in the extension stops collection and deletes anything still queued on the device.
It cannot delete data that has already been uploaded (see above).

## Threat model

| Threat | Current mitigation | Residual risk |
|--------|--------------------|---------------|
| Reading exact coordinates from an upload | Per-coordinate noise; kinematics derived from noisy positions | Low-noise default; aggregate shape is preserved |
| Re-identifying a person from movement style | None beyond noise | **High for a determined attacker**; treat data as pseudonymous |
| Leaking page content or typed text | Not collected; selectors and text dropped in the browser | Domain and path still reveal browsing context |
| Membership inference against a trained model | Stage 1: DP-SGD with a verified accountant and recorded budget | Stage 2/3 are not DP yet; per-trajectory (not per-person) unit; no model trained on real data yet |
| Someone downloading or deleting the dataset | Admin token, fail-closed | Token handling is the operator's responsibility |
| Malicious clients poisoning the dataset | Bot detector, validation, rate limit | Detector is heuristic |

## Reporting

Report privacy or security issues through GitHub Security Advisories on this repository.
