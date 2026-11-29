# DataFlow Native A/B Experiment

## Experiment Design

- Platform: Self-hosted Flagsmith
- Environment: Experiment Sandbox
- Feature flag: button_copy_test
- Control: Get Started
- Variant B: Start Free Trial
- Allocation: 50/50
- Conversion event: button_click
- Primary metric: CTA click-through rate
- Traffic source: Synthetic users

## Hypothesis

Changing the CTA from "Get Started" to "Start Free Trial"
is expected to increase click-through rate by approximately
35% relative to the control under the simulated traffic model.

## Results

| Metric | Control | Variant B |
|---|---:|---:|
| Participants | 152 | 148 |
| Conversions | 15 | 21 |
| Click-through rate | 9.87% | 14.19% |

Total participants: 300

Absolute improvement: 4.32 percentage points

Observed relative lift: 43.8%

Flagsmith estimated winner probability for Variant B: 83%

Reported credible interval: -46.1% to 133.6%

## Interpretation

Variant B achieved a higher observed conversion rate in the
synthetic experiment.

However, the credible interval includes zero, and the experiment
did not reach its planned minimum sample size of 2064 participants.

The result is directional, not conclusive. No automatic rollout
was performed.

## Traffic Transparency

All 300 experimental participants were simulated.

The simulator used assumed conversion probabilities of
10.5% for the control and 14.2% for Variant B.

These results demonstrate the complete Flagsmith experimentation
pipeline, not actual customer behaviour or independently
established commercial improvement.

## Experiment Isolation

Website UI feature flags use a separate Flagsmith environment
called DataFlow Development.

Demo mode prevents interactive demonstrations from contaminating
the recorded experiment telemetry.
