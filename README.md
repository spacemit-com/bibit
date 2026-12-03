# BiBit GUI

BiBit is the desktop client for an agent-assisted workspace. It combines a
React web interface with a Tauri/Rust desktop host for conversations, runtime
sessions, tools, attachments, settings, and keyboard-first quick chat.

[中文文档](README.zh.md) | English

For everyday use on Bianbu Desktop, see the [Chinese user guide](docs/user-guide/bianbu-desktop-user-guide.zh-CN.md).

## Overview

| Item | Value |
| --- | --- |
| Product name | BiBit |
| Application identifier | `com.dc.bibit.gui` |
| Current package version | See [`debian/changelog`](debian/changelog) |
| Default data directory | `BiBit/data` under the XDG data directory, normally `~/.local/share/BiBit/data` |
| Default assistant name | `BiBit` |
| License | Component-specific; see [`NOTICE`](NOTICE) and `LICENSES/` |

## Features

- Chat interface with streaming responses, rich messages, attachments, and
  conversation history.
- **Bianbu HTTP** runtime gateway for agent sessions, prompts, tool events,
  cancellation, and permission requests.
- Remote model providers, including OpenAI-compatible endpoints such as
  DeepSeek, with keyring-backed API keys, custom headers, and key rotation.
- Feature SDK and plugin interfaces for extending the desktop application. See each component’s build guide for its current packaging inputs.
- Keyboard-first input in the main window and quick chat, with screenshot
  attachments and desktop floating-ball and system-tray entries for quick
  questions.
- Linux Debian packaging for Bianbu/SpacemiT K3 `riscv64` targets.

## Architecture

```text
+--------------------------------------------------------------+
|                     React / TypeScript UI                    |
|  chat | sessions | models | attachments | settings | overlay |
+------------------------------+-------------------------------+
                               | Tauri IPC
+------------------------------v-------------------------------+
|                      Tauri 2 / Rust host                     |
| runtime gateway | commands | MCP | voice tool | keyring      |
+------------------------------+-------------------------------+
| Runtime adapters             | Model providers               |
| - Bianbu HTTP gateway        | - OpenAI-compatible APIs      |
|                              | - local and remote models     |
+------------------------------+-------------------------------+
```

### Repository layout

```text
web-app/       React application and UI feature modules
src-tauri/     Tauri host, Rust runtime gateway, commands, and tests
core/          Shared TypeScript packages
extensions/    Built-in extensions and integrations
features/      BiBit feature modules and feature contracts
packages/      Workspace packages
autoqa/        Automated UI and acceptance tooling
debian/        Debian/Bianbu packaging metadata and scripts
docs/          Architecture, protocol, development, and verification docs
```

## Build from source

For development on K3 / Bianbu Desktop, start with the [build guide](BUILDING.md) ([简体中文](BUILDING.zh-CN.md)). It walks through environment setup, compilation, packaging, installation, and troubleshooting using the existing Yarn / Tauri and Debian tools. No additional build scripts are needed.

- Compiling the GUI does not require Voice, Gateway, models, or all plugins to be deployed first.
- The native build produces a debug Debian package intended for local development and integration.
- If you already have a package, skip to [installation and startup](BUILDING.md#install-and-start).

Once the toolchain is ready, you can also use the standard Debian build:

```bash
sudo apt build-dep .
dpkg-checkbuilddeps
dpkg-buildpackage -us -uc -b
```

The package is written to `../bi-bit_<package-version>_riscv64.deb`. See the [build guide](BUILDING.md) for tool versions and runtime dependencies.

## Connect DeepSeek

DeepSeek uses the generic OpenAI-compatible provider path; there is no
DeepSeek-specific runtime or harness in this repository.

1. Open **Settings > Model Providers**.
2. Add an OpenAI-compatible provider and set the base URL to the endpoint from
   DeepSeek's documentation. For the public API, the conventional base URL is
   `https://api.deepseek.com/v1`; confirm the current value in DeepSeek's
   documentation.
3. Enter the API key and select or add the model ID exposed by that account,
   for example `deepseek-chat`. Model availability can change, so use the IDs
   returned by the provider rather than hard-coding a "latest" model.
4. Optionally configure custom headers and fallback API keys. Fallback keys are
   tried only on HTTP `401`, `403`, or `429`.

API keys are stored in the operating-system keyring and must never be committed
to the repository. Provider and custom-endpoint details are in
[`docs/src/pages/docs/desktop/remote-models/openai.mdx`](docs/src/pages/docs/desktop/remote-models/openai.mdx)
and
[`docs/src/pages/docs/desktop/remote-models/custom-endpoint.mdx`](docs/src/pages/docs/desktop/remote-models/custom-endpoint.mdx).

## Connect Bibit Voice

> This build exposes keyboard input only; the voice input UI is hidden. This
> section documents the host-side integration only.

The desktop host can connect to the local voice service over its Unix socket.
The Voice repository documents `$XDG_RUNTIME_DIR/bibit/audio.sock` and
`$XDG_RUNTIME_DIR/bibit/tool.sock`, bound to the current desktop session;
the machine-wide `/run/bibit` path is kept only as an upgrade fallback and is
not the current contract. Clients do not load KWS, VAD, or ASR models
themselves. See the
[Bibit Voice repository](https://github.com/spacemit-com/bibit-voice)
for service deployment and the protocol contract.

## Configuration and security

- API keys are sensitive and are never persisted in plaintext provider files.
- Runtime workspaces and permission receipts are stored under the application
  data directory.
- Permission decisions are fail-closed when a driver returns an unknown action.
- Desktop auto-update is disabled until BiBit has a signing key and update
  channel.
- Tauri capabilities are explicit; review changes under
  [`src-tauri/capabilities/`](src-tauri/capabilities/) before enabling new
  commands or plugins.

## Testing and verification

Common checks:

```bash
node .yarn/releases/yarn-4.5.3.cjs test
node --test scripts/linux-deb-config.test.mjs
node .yarn/releases/yarn-4.5.3.cjs feature:registry:check
```

## Upstream and license

This repository is based on Jan commit
`978d7eb4d7cc1393f29dfd88ba0e222066f72285`. Internal `@janhq/*` package names,
the `jan` assistant identifier, Jan model names, `jan-cli`, and migration keys
are retained only where compatibility or upstream dependencies require them;
they are not public BiBit product names.

- Upstream: <https://github.com/janhq/jan>
- Upstream author: Menlo Research
- BiBit repository: <https://github.com/spacemit-com/bibit>

The project retains the upstream mixed-license structure. The root upstream
work is Apache License 2.0; the Rust/Tauri host and some plugins declare MIT;
`core` and several extensions declare AGPL-3.0. Each component's `Cargo.toml`
or `package.json` is authoritative. Full texts are in
[`LICENSE`](LICENSE), [`LICENSES/MIT.txt`](LICENSES/MIT.txt),
[`LICENSES/AGPL-3.0.txt`](LICENSES/AGPL-3.0.txt), and [`NOTICE`](NOTICE).
