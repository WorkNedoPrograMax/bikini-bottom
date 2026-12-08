# Start here

Bikini Bottom is a private Electron app for managing work across local project folders. You add a project as a town, hand work to a character, and review what they did. A finished ticket can open a short walkthrough, quiz and tutor chat.

## Run the town

From this checkout, use Node.js 22.12 or later. Run `npm ci` to install the locked dependencies and build the native terminal module for Electron. Then run `npm start` to compile and open the town. `npm run launch` opens an already compiled checkout.

The first time the app opens, follow the welcome screen to choose a project folder and check your Claude login. Later launches reopen your saved towns. Closing the window hides it while characters keep working. To load an updated build, quit the running app from its menu before running `npm start` again.

Each project stores its town profile and history under `.bikini/`. The app stores its town list and settings separately in Electron's user data folder.

The current diagnostic file in that folder is `bikini-current.log`. The app keeps up to three rotated segments (`.1` through `.3`), caps each file at 16 MiB and expires segments after one week. The legacy `bikini.log` remains separate. Set `BIKINI_LOG_STDOUT=1` when launching to also mirror diagnostics to the terminal.

## Build and verify

- `npm run build` compiles the app.
- `npm test` compiles once, then runs every `scripts/check-*.mjs` check discovered in that directory. The lane setup check uses `/bin/zsh`.
- `npm run smoke` runs the lesson check in a real Electron window using a temporary project and profile and a fake model. Run the Electron check in a graphical session, or use `xvfb-run -a npm test` on headless Linux with Xvfb installed.
- `npm pack` builds and makes a local archive of the runnable app files. The archive needs the compatible Electron runtime and runtime dependencies, including `node-pty` rebuilt for Electron. Run `npm run launch` from the unpacked package with that toolchain available.

## Work on the app

Start with the current code in `src/main/`, `src/shared/` and `src/renderer/`. `CONTEXT.md` and `mockup/bikini-town.html` document the original design. Use the supplied art and audio under `assets/` and `sounds/`. Keep the app private.
