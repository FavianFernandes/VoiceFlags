<div align="center">

# VOICEFLAGS

### Speak the change. Confirm the intent. See the result.

**A voice-powered developer workspace for self-hosted Flagsmith, with a native A/B experimentation application.**

![Python](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white)
![Flagsmith](https://img.shields.io/badge/Flagsmith-Self--Hosted-6366F1)
![LiveKit](https://img.shields.io/badge/LiveKit-Realtime-00A8FF)
![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)

**WeMakeDevs × Flagsmith Hackathon 2026**  
**Track 1: Native A/B Experimentation · Track 3: Self-hosted Developer Tooling**

[Quick start](#quick-start) · [Architecture](#architecture) · [Experiment](#native-ab-experiment) · [Embed VoiceFlags](#embed-voiceflags-in-your-own-website) · [Testing](#testing-and-validation)

</div>

![VoiceFlags embedded in the DataFlow application](docs/screenshots/voiceflags-embedded.png)

*Actual running application: a resizable VoiceFlags workspace alongside DataFlow. The on-screen counters are isolated demo-session counters, not the recorded experiment results.*

## What is VoiceFlags?

Feature flags let teams change application behaviour without redeploying code. But developers still have to switch between dashboards, find the correct project and environment, interpret configuration values, and make changes carefully.

**VoiceFlags brings that workflow into the application itself.** A developer can ask a question or request a change in natural language, hear the proposed action, confirm it, and watch a real Flagsmith-controlled application update.

The assistant is not just a chatbot that explains feature flags. It is connected to the **Flagsmith Management API**, resolves the target environment, stages write operations, and verifies the resulting state before reporting success.

DataFlow, our reference application, demonstrates the other side of feature management: native Flagsmith A/B experimentation with identity-based assignment, conversion events, a warehouse-backed experiment and an evidence-based interpretation of results.

> **One integrated project, two complementary tracks:** measure a change through experimentation, and manage feature configuration through a reusable voice interface.

## At a glance

| 300 | 43.8% | 17 / 17 | 5 |
|:---:|:---:|:---:|:---:|
| Synthetic experiment participants | Observed relative CTA lift | Executed DataFlow regression tests passed | Live website UI flags |

The experiment used synthetic traffic; the measured lift is not proof of improvement with real customers. Two additional live tests were opt-in and skipped in the final offline suite.

## See it in action

![voiceflags live command](docs/screenshots/voiceflags-live-command.png)


| Say | See |
|---|---|
| “List all environments.” | Discover the environments in the connected project. |
| “Enable dark mode in DataFlow Development.” | Confirm the proposed change; the application switches theme. |
| “Set accent color to green in DataFlow Development.” | After confirmation, the application's accent colour changes. |
| “Disable announcement banner in DataFlow Development.” | The banner disappears after the verified update. |
| “Compare Development and Production.” | Inspect differences between environments. |

A floating holographic robot opens a draggable split-screen workspace. Resize, maximize or restore the assistant while retaining the voice connection. Close or minimize it to disconnect the session and restore the website.

<details>
<summary><strong>View the standalone VoiceFlags interface</strong></summary>

![Standalone VoiceFlags cinematic HUD](docs/screenshots/voiceflags-standalone.png)

</details>

## Hackathon track alignment

| | Track 1: Native A/B experimentation | Track 3: Self-hosted developer tooling |
|---|---|---|
| Deliverable | DataFlow experimentation application | VoiceFlags reusable developer assistant |
| Flagsmith integration | Node.js SDK, native experiment assignment, exposures and conversions | Management API for projects, environments and feature state |
| Demonstration | Real SDK-generated events from 300 synthetic identities, analysed in Flagsmith | Standalone HUD and an embeddable JavaScript widget controlling live application flags |
| Key distinction | A measured experiment, not a hardcoded comparison | A reusable tool built around a self-hosted instance, not just an installation |
| Evidence | [Experiment report](docs/EXPERIMENT_RESULTS.md) | Actual screenshots, live voice demo and source code |

## Core capabilities

### VoiceFlags

- Discover organisations, projects, environments and feature flags.
- Inspect flag state and remote configuration values.
- Create feature flags, enable or disable flags, and update remote values.
- Compare environments without making changes.
- Resolve missing or ambiguous command details across conversational turns.
- Require verbal confirmation for write operations and verify results by reading back the actual Flagsmith state.
- Suppress assistant-audio echoes to reduce accidental confirmations.
- Stream transcripts and spoken responses through a cinematic HUD.
- Run as a standalone developer interface or an embeddable, manually resizable workspace.

### DataFlow

- Native Flagsmith experiment assignment and conversion event tracking.
- Cookie-based session identity and server-side conversion eligibility checks.
- In-process conversion deduplication and fail-safe fallback.
- Separate non-emitting evaluation paths for demo interactions and variant probing.
- Live UI configuration through a separate Flagsmith environment.
- Synthetic traffic tooling, statistical checks and a guarded rollout workflow.
- No automatic rollout performed on the recorded experiment.

## Architecture

VoiceFlags separates the administrative control plane from application flag evaluation and experiment telemetry.

```mermaid
flowchart LR
    D["Developer"] --> H["VoiceFlags HUD / widget"]
    H <-->|"Audio + transcripts"| LK["LiveKit"]
    LK <--> A["Python voice agent"]
    A --> STT["Deepgram Nova-3"]
    A --> LLM["Groq GPT-OSS 20B"]
    A --> TTS["Rime Coda"]
    A --> G["Resolve / confirm / verify"]
    G <-->|"Management API"| F["Self-hosted Flagsmith"]
    H --> S["Local token server"]
    S --> LK
    DF["DataFlow Express app"] <-->|"UI environment SDK"| F
    DF <-->|"Experiment SDK + events"| F
    SIM["Synthetic traffic simulator"] -->|"Exposure + conversion events"| F
    PG["Development / Production Playground"] <-->|"Environment flag evaluation"| F
    F --> DB["PostgreSQL / experiment warehouse"]
```

### From speech to verified state

```mermaid
sequenceDiagram
    actor User as Developer
    participant HUD as VoiceFlags HUD
    participant Agent as Voice agent
    participant FS as Flagsmith Management API
    participant App as DataFlow
    User->>HUD: Enable dark mode in DataFlow Development
    HUD->>Agent: Speech via LiveKit
    Agent->>FS: Resolve project, environment and feature
    FS-->>Agent: Current state
    Agent-->>User: Request explicit confirmation
    User->>Agent: Yes, confirm
    Agent->>FS: Update feature state
    Agent->>FS: Read back feature state
    FS-->>Agent: Observed state
    Agent-->>User: Report verified outcome
    loop Periodic non-emitting UI flag refresh
        App->>FS: Evaluate UI environment flags
        FS-->>App: Current configuration
    end
```

The browser receives a room-scoped LiveKit join token, not the Flagsmith management credential. The Python worker performs privileged API operations server-side.

### Environment isolation

![flagsmith environments](docs/screenshots/flagsmith-environments.png)


Our demo uses one Flagsmith project, `VoiceFlags Demo`, with four environments.

| Environment | Responsibility |
|---|---|
| `Development` | Playground and feature management demonstration |
| `Production` | Independent Playground comparison (demo environment, not an actual production deployment) |
| `DataFlow Development` | Live website appearance and functionality |
| `Experiment Sandbox` | CTA experiment and synthetic telemetry |

The environments share project-level feature definitions but maintain separate feature states and SDK keys. DataFlow's UI flag client does not fall back to the experiment key and does not emit experiment events.

### Technology stack

| Layer | Technology |
|---|---|
| Feature management and experimentation | Self-hosted Flagsmith OSS, tested with image tag `2.295.2` |
| Voice transport | LiveKit |
| Speech recognition | Deepgram Nova-3, English |
| Language model | Groq, `openai/gpt-oss-20b` |
| Speech synthesis | Rime Coda |
| Voice activity detection | Silero VAD |
| Agent and management client | Python 3.12, LiveKit Agents, HTTPX |
| Standalone HUD and reusable widget | HTML, CSS, vanilla JavaScript, SVG, Shadow DOM, iframe |
| Reference application | Node.js 22, Express, Flagsmith Node.js SDK |
| Storage and infrastructure | Docker Compose, PostgreSQL |

Flagsmith itself is self-hosted. The demonstrated voice pipeline uses external voice and inference services, so this is not an offline or fully self-contained AI system.

## Native A/B experiment

### Hypothesis and methodology

**Hypothesis:** replacing “Get Started” with “Start Free Trial” would increase the CTA click-through rate by approximately 35% relative to the control under the specified synthetic traffic model.

| Parameter | Configuration |
|---|---|
| Experiment | DataFlow CTA Experiment |
| Environment | Experiment Sandbox |
| Feature flag | `button_copy_test` |
| Control | `Get Started` |
| Variant B | `Start Free Trial` |
| Traffic allocation | 100% eligible traffic, 50/50 split |
| Primary metric | CTA Click Rate |
| Conversion event | `button_click` |
| Direction | Higher is better |
| Traffic | Synthetic identities, assigned by the real Flagsmith SDK |
| Assumed conversion probabilities | Control 10.5%; Variant B 14.2% |
| Planned minimum sample | 2,064 participants |

The simulator requests assignments from Flagsmith rather than forcing a 50/50 result. It records experiment exposures and probabilistic conversion events, then flushes the SDK's event buffer. Flagsmith's native experiment dashboard calculates and displays the resulting comparison.

<details>
<summary><strong>View the native experiment metric configuration</strong></summary>

![Flagsmith native experiment metric configuration](docs/screenshots/experiment-setup.png)

</details>

### Recorded results

![experiment results](docs/screenshots/experiment-results.png)


| Metric | Control | Variant B |
|---|---:|---:|
| Enrolled participants | 152 | 148 |
| Conversions | 15 | 21 |
| Click-through rate | 9.87% | 14.19% |

```text
Control    9.87%   ██████████
Variant B 14.19%   ██████████████
```

| Comparison | Result |
|---|---:|
| Total participants | 300 |
| Total conversions | 36 |
| Absolute difference | +4.32 percentage points |
| Relative lift | +43.8% |
| Flagsmith estimated probability Variant B wins | 83% |
| Reported credible interval for relative lift | -46.1% to +133.6% |

The relative lift is calculated using the unrounded conversion rates:

`((21 / 148) / (15 / 152) - 1) × 100 ≈ 43.8%`

**Decision: keep the experiment running; do not declare a conclusive winner or roll out automatically.**

Variant B had the higher observed conversion rate, but the credible interval includes zero, and the recorded sample is below the planned minimum. Since the simulated conversion probabilities favour Variant B by design, the result validates the measurement pipeline rather than demonstrating an independently discovered customer preference.

Interactive demo sessions are isolated from the recorded experiment by `DEMO_MODE=true`. The UI flags are also evaluated through a separate, non-emitting client.

Read the [full experiment report](docs/EXPERIMENT_RESULTS.md).

## Quick start

### 1. Prerequisites

- Git or a downloaded copy of this repository.
- Docker Desktop with Docker Compose.
- Python **3.12** (tested with 3.12.0).
- Node.js **22** and npm (tested with 22.19.0 / 10.9.3).
- A modern browser with microphone permissions; the demonstrated setup used Windows and Microsoft Edge.
- Internet connectivity and credentials for LiveKit, Deepgram, Groq and Rime.

The commands below use Windows PowerShell, the environment used during development. Start in the downloaded repository root.

```powershell
$root = (Get-Location).Path
```

### 2. Start self-hosted Flagsmith

![self hosted infrastructure](docs/screenshots/self-hosted-infrastructure.png)


```powershell
cd "$root\flagsmith-oss"
docker compose up -d
docker compose ps
curl.exe -s http://localhost:8000/version/
```

Open [http://localhost:8000](http://localhost:8000). Complete the initial account and organisation setup. Confirm the version response indicates `experimentation_enabled: true`. The supplied Compose file was used with Flagsmith 2.295.2; if its image tag is floating, later versions may behave differently.

Do not delete Docker volumes if you want to retain projects, configuration and experiment results.

### 3. Configure Flagsmith

Create a project named `VoiceFlags Demo` (or use an existing project) and the four environments listed in [Environment isolation](#environment-isolation).

Create these project-level features and configure their environment-specific states.

| Feature | Type / example value | Effect in the reference UI |
|---|---|---|
| `dark_mode` | Boolean, enabled or disabled | Dark/light theme |
| `announcement_banner` | Boolean + text value such as `Welcome to DataFlow` | Banner visibility and copy |
| `analytics_panel` | Boolean | Telemetry panel visibility |
| `chat_widget` | Boolean | Demo customer support widget |
| `accent_color` | Enabled with `purple`, `green` or valid hex colour | Application accent |
| `button_copy_test` | Enabled in Experiment Sandbox, control value `Get Started` | CTA experiment |

Configure the first five flags in `DataFlow Development`. Use different values in `Development` and `Production` to demonstrate environment comparison. Leave the experiment flag isolated from live UI changes.

In the native experimentation interface:

1. Select `Experiment Sandbox` and configure a PostgreSQL warehouse connection. Use the database service hostname and credentials from your own Compose configuration when the Flagsmith backend connects inside the Docker network.
2. Create the CTA experiment on `button_copy_test`.
3. Set the control value to `Get Started` and the second variant to `Start Free Trial`.
4. Set eligible traffic to 100% with a 50/50 allocation.
5. Create an occurrence metric named `CTA Click Rate` using event `button_click`, with higher values preferred.
6. Launch the experiment. Record the actual experiment ID and project ID for DataFlow's configuration.

Create a Flagsmith organisation API key with permissions needed for the intended management operations. Copy the separate environment SDK keys for Development, Production, DataFlow Development and Experiment Sandbox. Never publish these values.

The tested management API path used environments with v2 feature versioning disabled. Compatibility with other feature-versioning configurations has not been fully established.

### 4. Obtain service credentials

| Service | Where to configure | Variables |
|---|---|---|
| [LiveKit](https://cloud.livekit.io/) | Create or select a project and obtain its WebSocket URL and API credentials | `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` |
| [Deepgram](https://console.deepgram.com/) | Create an API key | `DEEPGRAM_API_KEY` |
| [Groq](https://console.groq.com/) | Create an API key with access to the configured model | `GROQ_API_KEY` |
| [Rime](https://rime.ai/) | Obtain a TTS API key with access to Coda | `RIME_API_KEY` |
| Your local Flagsmith instance | Organisation management key and separate environment SDK keys | `FLAGSMITH_API_TOKEN` and environment-specific key variables |

Provider usage may incur charges depending on your account. The application does not require Gemini, ElevenLabs or a separate OpenAI API key for the demonstrated voice pipeline.

### 5. Install and configure VoiceFlags

```powershell
cd "$root\voiceflags"
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
Copy-Item .env.example .env
notepad .env
```

Fill in the provider credentials and Flagsmith organisation key in the local `.env`. Keep the default local API URL and port:

```dotenv
FLAGSMITH_API_URL=http://localhost:8000/api/v1/
PORT=3000
LIVEKIT_TOKEN_TTL_SECONDS=600
VOICEFLAGS_ALLOWED_ORIGINS=http://localhost:5000,http://localhost:4000,http://localhost:4001
```

If PowerShell blocks activation, use `Set-ExecutionPolicy -Scope Process RemoteSigned` for that terminal, or invoke `.\.venv\Scripts\python.exe` directly.

Run the worker and the web server in **separate terminals**, each opened in `voiceflags/` with the environment activated:

```powershell
# Terminal A: Voice agent
python agent.py dev
```

```powershell
# Terminal B: Frontend and token server
python server.py
```

Wait for the worker to register. Open [http://localhost:3000](http://localhost:3000), click the microphone, allow permission, and say “List all environments.”

### 6. Install and configure DataFlow

In a new terminal, from the repository root:

```powershell
cd dataflow
npm ci
Copy-Item .env.example .env
notepad .env
```

Fill in the actual values:

| Variable | Value |
|---|---|
| `FLAGSMITH_ENVIRONMENT_KEY` | Experiment Sandbox SDK key |
| `FLAGSMITH_LOCAL_TEST_ENVIRONMENT_KEY` | Same Experiment Sandbox SDK key |
| `FLAGSMITH_UI_ENVIRONMENT_KEY` | Different SDK key from DataFlow Development |
| `FLAGSMITH_API_TOKEN` | Flagsmith organisation management key |
| `FLAGSMITH_EXPERIMENT_ID`, `FLAGSMITH_PROJECT_ID` | Actual IDs from your instance |
| `FLAGSMITH_API_URL`, `FLAGSMITH_SDK_API_URL` | `http://localhost:8000/api/v1/` |
| `FLAGSMITH_EVENTS_API_URL` | `http://localhost:8000/api/` |
| `FLAGSMITH_DASHBOARD_URL` | `http://localhost:8000` |
| `DEMO_MODE` | `true` for interactive demonstrations |
| `VOICEFLAGS_WIDGET_ENABLED` | `true` to enable the local embedded assistant |

Use a separate PowerShell terminal to avoid inheriting the VoiceFlags `PORT=3000` setting. Start DataFlow:

```powershell
$env:PORT = "5000"
$env:NODE_ENV = "development"
$env:DEMO_MODE = "true"
$env:VOICEFLAGS_WIDGET_ENABLED = "true"
npm start
```

Open [http://localhost:5000](http://localhost:5000), click the glowing robot in the lower-right corner and connect the microphone. Use the divider to adjust the assistant width.

### 7. Optional: run the environment Playground

Configure its separate `.env` with the Development and Production SDK keys.

```powershell
cd playground
Copy-Item .env.example .env
notepad .env
```

Run the commands below in two separate terminals, each in `playground/`. Use the installed VoiceFlags Python environment if the Playground needs its dependencies.

```powershell
python server.py --env development --port 4000
```

```powershell
python server.py --env production --port 4001
```

Compare [Development](http://localhost:4000) and [Production](http://localhost:4001) while updating only the Development environment.

### Service map

| Local URL | Service |
|---|---|
| `http://localhost:8000` | Self-hosted Flagsmith |
| `http://localhost:3000` | Standalone VoiceFlags |
| `http://localhost:3000/?embed=1` | Responsive embedded HUD |
| `http://localhost:4000` | Development Playground |
| `http://localhost:4001` | Production Playground |
| `http://localhost:5000` | DataFlow reference application |

The Playground is optional. Only Flagsmith, the VoiceFlags worker/server and DataFlow are needed for the integrated demonstration.

## Embed VoiceFlags in your own website

![voiceflags launcher](docs/screenshots/voiceflags-launcher.png)


VoiceFlags is designed to be reused beyond DataFlow. Start the VoiceFlags worker and server, then add this snippet to a trusted local development page:

```html
<script
  src="http://localhost:3000/widget.js"
  data-mode="overlay"
  defer>
</script>
```

For a website that supports a resizable layout, use split-screen mode:

```html
<script
  src="http://localhost:3000/widget.js"
  data-mode="split"
  data-width="40"
  defer>
</script>
```

| Option | Behaviour |
|---|---|
| `data-mode="overlay"` | Floating assistant; safer default for arbitrary host layouts |
| `data-mode="split"` | Shrinks the host content area to make space for the assistant |
| `data-width="40"` | Initial assistant width as a percentage of the viewport |

Add your exact trusted local website origin, including its port, to `VOICEFLAGS_ALLOWED_ORIGINS` in `voiceflags/.env`, then restart the VoiceFlags web server.

The widget derives its backend origin from the script URL, loads the existing HUD only on demand, and uses an iframe for the voice session. Its outer styles are isolated using Shadow DOM. Resizing does not recreate the iframe.

**Important:** embedding provides the voice control interface, not automatic feature-to-UI mapping. Your application must already evaluate Flagsmith flags and implement behaviour for those flags. DataFlow's [`ui-flags.js`](dataflow/lib/ui-flags.js) and [`server.js`](dataflow/server.js) provide a reference implementation. Split-screen mode may require responsive host CSS for fixed elements and narrow layouts.

The widget is intended for trusted local developer websites. Public websites, arbitrary remote origins and multi-user production administration are outside the tested scope.

## Reproduce the synthetic experiment

Use only your own isolated local Experiment Sandbox. Confirm that the native experiment is running and the local test environment key is configured. Do not run the simulator against a production or real-customer experiment.

From `dataflow/`:

```powershell
$env:NODE_ENV = "development"
$env:DEMO_MODE = "false"

try {
    node scripts/simulate-realistic.js --users=300 --confirm-simulate
} finally {
    $env:DEMO_MODE = "true"
}
```

This intentionally generates synthetic exposure and conversion telemetry. It does not need the interactive DataFlow server to be stopped, provided that server remains in demo mode.

Open the native experiment dashboard and examine allocation, conversions, posterior estimates and the credible interval. Each run generates new identities, so repeating it adds participants. Use a fresh experiment for an independent reproduction. Exact results vary because assignment and conversions are probabilistic.

## Testing and validation

### DataFlow

```powershell
# From dataflow/
node --check server.js
npm test
```

Final offline integration regression results: **17 passed, 0 failed, 2 skipped**. This covers assignment, fail-safe behaviour, conversion deduplication, non-emitting demo evaluation, SDK contracts, simulation safeguards, local endpoint configuration and UI flag isolation.

The intentionally simulated SDK outage and tracking failures in test output are part of the regression suite.

Optional live, non-emitting SDK checks:

```powershell
$env:RUN_LIVE_TESTS = "true"
try {
    npm run test:rigor
} finally {
    $env:RUN_LIVE_TESTS = "false"
}
```

An earlier live rigor run passed all five tests against the self-hosted instance. The optional checks were not rerun in the final offline result above.

### VoiceFlags

```powershell
# From voiceflags/ with .venv activated
python -m py_compile agent.py flagsmith_client.py server.py test_agent.py
python -m unittest test_agent -v
```

Nine agent/client regression tests passed during development, covering clarification, verification failure, duplicate speech suppression, echo handling and tool schema validation. The recorded nine-test run predates the last agent revision; rerun it against the final checkout.

Read-only connectivity check:

```powershell
python flagsmith_client.py
```

### Local endpoints

```powershell
curl.exe -s http://localhost:3000/api/status
curl.exe -s http://localhost:3000/api/flagsmith/status
curl.exe -I http://localhost:3000/widget.js
curl.exe -s http://localhost:5000/health
curl.exe -s http://localhost:5000/api/ui-flags
```

The widget endpoint returned HTTP 200 with JavaScript content type in the live local setup. The health endpoint does not independently prove that a LiveKit worker is active.

### Manual demo checklist

- [x] Standalone HUD and Flagsmith connectivity.
- [x] Native A/B assignment and recorded synthetic experiment.
- [x] Real-time voice-controlled changes to the reference application.
- [x] Embedded split-screen, resizing, maximize/restore and session lifecycle, as reported by the team after live browser testing.
- [ ] Independent clean-machine installation and production security review.

## Security, limitations and engineering decisions

| Implemented safeguard | Scope / limitation |
|---|---|
| Explicit confirmation and verified read-back for mutations | An intentional user interaction safeguard, not identity-based authentication |
| Localhost-bound VoiceFlags token server | Trusted local development only |
| Host checks, token request header and frame-ancestors allowlist | Reduces browser-origin misuse; not a substitute for access control |
| Short-lived, server-generated room join tokens | Tokens authorize access to a LiveKit room; they are not Flagsmith management credentials |
| Management keys remain server-side | Developers still need to protect their local `.env` and rotate exposed credentials |
| Separate SDK clients and environment keys | UI changes and demo sessions are kept separate from experiment telemetry |
| In-process conversion deduplication | State resets on restart and is not shared across multiple replicas |
| Rollout mutation disabled | No automated rollout of the recorded experiment |
| Synthetic results clearly disclosed | No causal or commercial conclusions about real customers |

Additional limitations:

- Speech recognition may occasionally truncate or misrecognise environment names and values; clarification and confirmation help but do not eliminate these errors.
- The demonstrated voice pipeline is English and depends on external providers.
- The interface controls configured application behaviour; it does not generate new website functionality from an arbitrary flag.
- This is a local hackathon prototype. Production use would require authenticated and authorized users, scoped permissions, stronger audit and rate limits, secure transport and deployment review.
- A fresh installation requires manual Flagsmith project, feature, experiment and warehouse setup. Database state and personal API credentials are not bundled.
- The copied DataFlow utility scripts include earlier experiment/reporting workflows. The recommended reproduction path is the documented local simulator and native dashboard; review legacy utility scripts before using them with other environments.
- A scan of the release against known local credentials returned no matches. This is not a comprehensive secret or security audit.

Never commit `.env`, API keys, join tokens, raw voice recordings, dependency directories or private experiment data. Use a test project and least privilege where possible.

## Troubleshooting

| Symptom | Check |
|---|---|
| Flagsmith unavailable | Start Docker Desktop; check `docker compose ps` and port 8000. |
| Native experiment UI unavailable | Inspect `/version/` and the Compose experimentation setting. |
| HUD loads but voice does not respond | Check that `python agent.py dev` is registered and provider keys are configured. |
| Token request denied | Load the matching VoiceFlags HUD from the local server, not from a file or untrusted origin. |
| Microphone blocked in embedded HUD | Check browser microphone permission, local secure-context behaviour, the iframe permission delegation and trusted origin allowlist. |
| Widget missing | Confirm `/widget.js` returns 200 and DataFlow is running with `DEMO_MODE=true`, `VOICEFLAGS_WIDGET_ENABLED=true` and non-production settings. |
| Flag changes do not appear | Check the target environment and `/api/ui-flags`; ensure the UI SDK key is distinct from the experiment key. |
| Port already in use | Identify the process using the port and stop only the stale instance. Do not kill unrelated services. |
| Experiment results unchanged during interactive demo | Expected when `DEMO_MODE=true`; run the intentional local simulator only when desired. |

## Repository structure

```text
.
├── voiceflags/
│   ├── agent.py                 # Voice agent, confirmation and tool orchestration
│   ├── flagsmith_client.py      # Flagsmith Management API client
│   ├── server.py               # Local HUD, widget, token and status endpoints
│   ├── index.html              # Standalone and embedded HUD
│   ├── widget.js               # Reusable launcher and resizable workspace
│   ├── test_agent.py
│   ├── requirements.txt
│   └── .env.example
├── dataflow/
│   ├── server.js               # Express app and native experiment integration
│   ├── lib/                    # SDK config and UI flag evaluation
│   ├── scripts/                # Simulation, statistical and reporting utilities
│   ├── test/                   # Regression suites
│   ├── package.json
│   ├── package-lock.json
│   ├── LICENSE
│   └── .env.example
├── playground/                 # Independent environment demonstration
├── flagsmith-oss/              # Self-hosted Docker Compose configuration
├── docs/
│   ├── EXPERIMENT_RESULTS.md
│   └── screenshots/
└── README.md
```

## What's next

- Scoped, authenticated developer access with per-environment authorization.
- A reproducible bootstrap workflow for local projects and native experiments.
- Stronger automated browser and session-lifecycle testing.
- Optional integrations for additional developer workflows and more host applications.

These are proposed future improvements, not features claimed as implemented.

## Meet the Team

| Team Member | Contributions |
|---|---|
| [Favian Fernandes](https://github.com/FavianFernandes) | VoiceFlags architecture, AI voice agent, Flagsmith Management API, self-hosted infrastructure, cinematic HUD, reusable widget, system integration and testing. |
| [Abhishek Shahapur](https://github.com/Abhishek-ias) | DataFlow application, native A/B experimentation, experiment design, telemetry, statistical analysis and conversion tracking. |
| [Kushal Samantri](https://github.com/Kushalsamantri) | Collaborative technical support, problem-solving and development assistance across VoiceFlags and DataFlow. |

## Credits and licensing

Built by the VoiceFlags and DataFlow hackathon team for the WeMakeDevs × Flagsmith Hackathon 2026.

DataFlow builds on the [original DataFlow project](https://github.com/Abhishek-ias/DataFlow-Flagsmith-A-B-Experimentation). Its existing [license and contributor attribution](dataflow/LICENSE) are retained. The project also uses Flagsmith, LiveKit, Deepgram, Groq, Rime and their respective dependencies. Third-party components remain subject to their own license terms.

The root VoiceFlags source does not yet have a confirmed standalone license in the supplied release. A public repository alone does not grant an open-source license; maintainers should add their agreed license before inviting redistribution.

---

<div align="center">

**VOICEFLAGS**  
*From spoken intent to verified feature state.*

Built with Flagsmith. Designed for developers.

</div>



### License

VoiceFlags and its Playground are released under the [MIT License](LICENSE).

DataFlow retains its [original license](dataflow/LICENSE).
Flagsmith and other third-party dependencies retain their respective licenses.
