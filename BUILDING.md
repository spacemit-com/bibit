# Building BiBit on K3

[English (primary)](BUILDING.md) | [简体中文](BUILDING.zh-CN.md)

This guide walks you through building the BiBit desktop client from source on a SpacemiT K3 running Bianbu Desktop, and producing an installable Debian package. All compilation steps run on the `riscv64` device; cross-compilation is out of scope.

BiBit consists of a React frontend and a Tauri/Rust desktop host. **To build the GUI alone, you do not need to start Voice or Gateway, install models, or deploy all plugins.** Prepare those components when installing and using the corresponding features.

Start by reading [Install and start](#install-and-start) if you already have a usable package and only want to run the application. For everyday use, see the [user guide (Chinese)](docs/user-guide/bianbu-desktop-user-guide.zh-CN.md).

- [Prepare the build environment](#prepare-the-build-environment)
- [Get the source and install project dependencies](#get-the-source-and-install-project-dependencies)
- [Build the Debian package](#build-the-debian-package)
- [Run checks and debug in development](#run-checks-and-debug-in-development)
- [Install and start](#install-and-start)
- [Confirm the application works](#confirm-the-application-works)
- [Troubleshooting](#troubleshooting)

## Prepare the build environment

### System and tools

This guide targets the Bianbu Desktop 4.0 series on K3. Other distributions may differ in system libraries and graphics stack, and must be verified separately.

| Tool or component | Requirement |
| --- | --- |
| Node.js | 22 LTS recommended; lower versions are not verified by this workflow |
| Yarn | `4.5.3`; use the version bundled with the repository |
| Rust / Cargo | Rust at least `1.88`, see [Cargo.toml](src-tauri/Cargo.toml) |
| System build tools | GCC/G++, Make, pkg-config |
| GUI development libraries | WebKitGTK 4.1, GTK 3, gtk-layer-shell, etc., see the install command below |
| Debian packaging tools | debhelper, dpkg-dev; the latter provides package version queries, dependency checks, and packaging commands |

Building can be done in a terminal. To run the application, use an ordinary user's Bianbu desktop session and the system-provided PowerVR graphics stack.

### Install system dependencies

On the K3, run:

```bash
sudo apt update
sudo apt install build-essential debhelper dpkg-dev ca-certificates curl git \
  nodejs python3 pkgconf cargo rustc \
  libdbus-1-dev libgtk-3-dev libgtk-layer-shell-dev \
  libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev \
  libssl-dev libxdo-dev
```

After installation, check that the tool versions and development libraries are available:

```bash
node --version
rustc --version
cargo --version
pkg-config --modversion gtk+-3.0 webkit2gtk-4.1 gtk-layer-shell-0 openssl
```

If the Node.js or Rust version in the package source is lower than required, first upgrade using a trusted distribution package for Bianbu `riscv64`. Confirm the target architecture before downloading; generic Linux installers do not necessarily provide `riscv64` packages.

Network access is also needed for the npm Registry, crates.io, and the Git dependencies in [Cargo.lock](src-tauri/Cargo.lock). The build also installs plugin dependencies in [src-tauri/plugins](src-tauri/plugins/) using separate lockfiles; an offline environment needs caches prepared in advance for both sets of Yarn dependencies and the Cargo dependencies.

## Get the source and install project dependencies

Public source: [spacemit-com/bibit](https://github.com/spacemit-com/bibit). Start from the root of the source checkout and use the guide for that revision.

```bash
uname -m
dpkg --print-architecture
git rev-parse HEAD
dpkg-parsechangelog --show-field Version
```

The first two commands should output `riscv64`. The last two record the source commit and the package version respectively, so the same build can be reproduced later. To reproduce a specific release, use the tag or commit specified by the maintainers.

All of the following commands run from the repository root with an ordinary user. Yarn ships with the source tree and does not need a separate global installation:

```bash
node .yarn/releases/yarn-4.5.3.cjs --version
node .yarn/releases/yarn-4.5.3.cjs install --immutable
node scripts/bump-version.mjs --check
node .yarn/releases/yarn-4.5.3.cjs feature:registry:check
```

The Yarn version should be `4.5.3`; once the other commands finish normally with exit code 0, you can continue.

`--immutable` installs dependencies from the lockfile and avoids changing version combinations during the build. If installation fails, first check the Yarn version, the network, and the full error message. The repository selects WASM implementations for some frontend dependencies to support `riscv64`; keeping [.yarnrc.yml](.yarnrc.yml), the lockfiles, and the resolutions in `package.json` helps reproduce this combination.

## Build the Debian package

### Build with Yarn / Tauri

The first build compiles the frontend, plugin APIs, and Rust code, which takes considerable time and memory. The settings below limit some parallel tasks; the Node.js heap limit is 12 GiB — lower it according to the device's available memory, and reduce Cargo parallelism when memory is tight.

```bash
export YARN_TASK_POOL_CONCURRENCY=1
export NODE_OPTIONS=--max-old-space-size=12288
export CARGO_BUILD_JOBS=4
node .yarn/releases/yarn-4.5.3.cjs build:deb:linux
```

This entry point generates the Feature registry, compiles the plugin JS API and shared extensions, prepares icon and license resources, and then has Tauri build the frontend and native program. The frontend build is already included in the flow, so `build:web` does not need to be run separately in advance.

> **Build type**
>
> `build:deb:linux` produces a **debug Debian package intended for local development and integration**, with automatic updates disabled. When distributing the artifact, state this build type as well.

The default artifact locations are below. Query `<version>` with `dpkg-parsechangelog -S Version`.

| Path | Contents |
| --- | --- |
| `web-app/dist/` | Frontend assets embedded in the desktop program |
| `src-tauri/target/debug/bibit-gui` | Native executable |
| `src-tauri/target/debug/bundle/deb/BiBit_<version>_riscv64.deb` | Development package available for local installation |

If `CARGO_TARGET_DIR` is set, replace `src-tauri/target` in the table with that directory.

### Build with Debian packaging tools

Choose this path when you need the Debian toolchain to produce the package, `.buildinfo`, `.changes`, and similar files. It invokes the same Yarn / Tauri build entry point, and **you do not need to complete the previous section's build manually first**.

```bash
dpkg-checkbuilddeps
dpkg-buildpackage -us -uc -b
```

`dpkg-checkbuilddeps` lists build dependencies that are not yet satisfied. You can also run `sudo apt build-dep .` in the source root to install them according to [debian/control](debian/control), provided the configured package sources can supply the required versions.

[debian/rules](debian/rules) installs the locked Yarn dependencies, checks the version, runs `build:deb:linux` and the Linux packaging tests, and then hands over to debhelper to produce the final package. Output is written to the parent of the source directory, for example:

```text
../bi-bit_<version>_riscv64.deb
```

Both packaging paths include the same debug program. Here `-us -uc` only means the Debian build-related files are not signed; this is unrelated to any plugin packaging step.

## Run checks and debug in development

First run the quicker version, plugin registry, and Linux packaging checks:

```bash
node scripts/bump-version.mjs --check
node .yarn/releases/yarn-4.5.3.cjs feature:registry:check
node .yarn/releases/yarn-4.5.3.cjs test:packaging:linux
```

To check unit/component behavior of the frontend, shared packages, and extensions, run:

```bash
node .yarn/releases/yarn-4.5.3.cjs test
```

If you changed plugin platform code, also run `test:features`. These checks find code or packaging configuration issues; installation and actual business behavior still need to be confirmed as described later.

If you want to modify and debug at the same time, start development mode in a logged-in desktop session:

```bash
node .yarn/releases/yarn-4.5.3.cjs dev
```

## Install and start

### Prepare runtime dependencies

After the build, install the local package with `apt`, which also checks runtime dependencies. The main components include:

- `bibit-voice` and the runtime, filesearch, agenthub, and memory plugin packages.
- `bianbu-agent-runtime >= 0.1.200`.
- GTK/WebKit, gtk-layer-shell, EGL/GLES, and Bianbu PowerVR components.

For the full list, see [debian/control](debian/control) and the [Tauri Linux configuration](src-tauri/tauri.linux.conf.json). The background services required by the plugins are provided by the respective components; install the Security component separately according to the features you need.

First confirm that the corresponding Bianbu package sources are available, or have local installation packages for the components ready. If `apt` reports that a package cannot be found, check the system version and the component source before continuing.

### Check and install the local package

The example below uses the Tauri artifact in the default directory and runs in the source directory used for the build:

```bash
VERSION=$(dpkg-parsechangelog -S Version)
CARGO_OUTPUT=${CARGO_TARGET_DIR:-src-tauri/target}
BIBIT_DEB="$CARGO_OUTPUT/debug/bundle/deb/BiBit_${VERSION}_riscv64.deb"
dpkg-deb -f "$BIBIT_DEB" Package Version Architecture Depends
dpkg-deb -c "$BIBIT_DEB"
sudo apt install "$(realpath "$BIBIT_DEB")"
```

Before installing, confirm that the architecture is `riscv64` and that the package name and version match expectations. If you use the Debian toolchain artifact, set `BIBIT_DEB` to `../bi-bit_${VERSION}_riscv64.deb`. Install one of the two.

### Start the application

In an ordinary user's Bianbu desktop session, open BiBit from the application menu, or run:

```bash
bibit-gui
```

`bibit --help` shows the CLI entry point provided with the package. The desktop application runs as an ordinary user and does not need root.

When using **Bianbu Runtime**, add a model in **Settings → Management → Model list**, test the connection, and confirm it is selected as the current model. Experts without a fixed model use it, and a model must still be selected before a new Runtime chat message can be sent. The connection address and API Key are stored by Runtime and do not go into the GUI's own provider system keyring. If the **Management** group is not present in Settings, check whether the Runtime plugin is installed, enabled, and loaded successfully. A local Gateway model being ready on the device does not mean Runtime has selected a chat model.

## Confirm the application works

You can do a basic check in the following order. Use a dedicated test account or workspace, and record the GUI commit, Runtime, model ID, and service versions.

1. Open Settings and confirm the selected Runtime is available. When using Bianbu Runtime, check that the current model is selected in **Management → Model list**; services that are not installed should show a corresponding prompt.
2. Create a session and send "Reply only: native build verification passed". Confirm that you receive a streaming reply from the configured model, with no authentication or connection errors.
3. Close and reopen the application, and confirm the session and replies are still there. Send another message and cancel it, then check that the UI returns to a sendable state.
4. If plugins are installed, restart as prompted by the application, confirm the plugins are loaded, and actually invoke the corresponding features.
5. If file search or memory is enabled, continue checking according to the respective component's documentation. The GUI currently only exposes keyboard input; to verify the Voice service, check it separately in the Voice repository according to its guide.

Seeing the window or receiving a model reply means the corresponding part works; other component features can be checked as needed.

## Troubleshooting

| Problem | Check first |
| --- | --- |
| Rust version too low or Cargo download fails | Check `rustc --version`, `cargo --version`, and the first error; confirm CA, crates.io, and the Git dependencies in the lockfile are reachable |
| WebKit, GTK, or gtk-layer-shell not found | Re-run `pkg-config --modversion` above and confirm the corresponding development packages (`-dev`) are installed |
| Frontend reports a native binding that does not support riscv64 | Confirm Yarn is `4.5.3`, and keep the repository's lockfiles, WASM resolutions, and `supportedArchitectures` configuration |
| Build process is killed, or memory/disk is insufficient | Check system logs and free space, lower `CARGO_BUILD_JOBS`, and adjust `NODE_OPTIONS` according to actual memory |
| `apt` cannot satisfy Bibit or PowerVR dependencies | Confirm the Bianbu version, package sources, and component packages; keep the specific missing-package information from `apt` |
| Plugins are not loaded | Check the plugin version, install location, enabled state, and host logs, and complete the prompted restart |
| Window, graphics, or tray display issues | Record the desktop session, GPU, and WebKit versions and logs, and confirm the system PowerVR components are complete |

When reporting a problem, include the source commit, system and tool versions, the commands you ran, and the relevant logs starting from the first error. Remove keys and account information.
