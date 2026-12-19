# dsh-agy

Native Antigravity CLI main-agent preset for DeepSeek Harness.

## Requirements

- Node.js `>=22.7.0`
- An installed and logged-in local `agy` CLI

## Capabilities

- Runs the native `agy` main-agent runtime with `--input-format stream-json --output-format stream-json`.
- Forwards only the latest real user prompt (`source.kind === 'user'` or an unsourced user input), ignoring injected reminders.
- Renders Antigravity native tool activity as folded progress in independent `reasoning` blocks using `[Antigravity tool progress: <name> (<id>)]` headings; it never emits executable `tool-call` blocks to DSH.
- Passes Antigravity permission requests through DSH approval.
- Exposes abnormal process exits with `exitCode`, `signal`, and the collected stderr tail.
- Periodically checks for newer stable compatible releases through the DSH plugin manager and installs them with the host's rollback-capable update and HMR flow when no model request is active.

## Known limitations

- The current `agy 1.6.0` `stream-json` input accepts only `text` content blocks. Image and other multimodal inputs are not forwarded yet.
- Automatic online updates take effect only after a version that contains this updater has been started once. One restart is still required to activate that first version; later releases update through DSH's plugin manager without restarting DSH.

## Configuration

- `agyPath` (optional string, default `""`): path to the `agy` executable. When empty, the plugin resolves `agy` from the host subprocess PATH.
- `autoUpdate` (optional boolean, default `true`): periodically check for a newer stable compatible release and install it through DSH's `pluginManager` service. Requires the host's profile HMR service; otherwise it does nothing.

The provider is `dsh-agy` and the preset is `agy`.

## Usage endpoints

- `GET /plugins/dsh-agy/usage`: runs `agy usage --json` and returns `{ fetchedAt, agy }`.
- `GET /plugins/dsh-agy/capabilities`: runs `agy models` and `agy --help`, returning `{ fetchedAt, provider: "agy", capabilities: { models, cliHelp } }`.

Install this package only on machines where the `agy` CLI is available and signed in.
