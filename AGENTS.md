# DevNow

- Follow the shared conventions in `/root/CONVENTIONS.md` when available. Use conventional commits.
- Work on `dev`. Merge `dev` into `main` for releases. GitHub Actions tags the release and advances the major branch.
- Update the relevant documentation in the same change. Keep setup and usage in `README.md` and implementation and verification in `docs/`.
- Track source patches, build scripts, and tests. Keep generated runtimes and frontend builds out of Git.
- App changes are made in a patched upstream checkout and written back with `./refresh-patches.sh <checkout>`; never edit `patches/` by hand.
- After every app change, also update the live instance once tests pass. Frontend: run `node install-chat-frontend.mjs <verified dist>` from `/root/.local/share/devnow`. Server: rebuild there and run `./apply-service.sh` there; it restarts `devnow.service` only when agent sessions are idle. Then check `curl -fsS http://127.0.0.1:3001/health` and that the served page loads the new build's assets.
