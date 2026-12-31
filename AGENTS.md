# Coding guidelines

## Project layout
- Frontend: Vue (options API) in `src/frontend`, root component in `src/frontend/main.ts`.
- Backend: `src/backend`. Tests: `tests/*.tests.ts`.
- Use yarn, not npm.

## Coding style
- JavaScript/TypeScript strings use double quotes.
- Do not use Vue's provide/inject; always pass dependencies as props.

## How to implement preferences
- Every preference is a field of `GikopoipoiPreferences` (`src/frontend/types.ts`), with its default set in `loadPreferencesFromLocalStorage()` (`src/frontend/preferences.ts`).
- Read preferences only from the root component's `this.preferences`. Other components receive the whole preferences object as a prop, never individual values or a copy.
- Write preferences only via `setAndPersist(preferences, key, value)`, which updates the object and persists to local storage. Never write to local storage directly.
- Use `isInfoboxVisible` as the reference implementation.

## Verifying changes
- Before reporting a task as done, run `yarn build` and `yarn test` and fix any errors they show.
- Many users run the user script https://github.com/iwamizawa-software/poipoi-extension, so test changes with it loaded. Hints:
  - The script is `src/poipoi-extension.js` in that repo. It runs in the page's main world after the page has loaded, so inject it (e.g. Playwright's `page.addScriptTag()`) after load, not before. `window._vueApp` appears once it has hooked into the app.
  - The dev servers (Vite on localhost:5173, backend on 8085) serve the working tree.
  - Watch for uncaught page errors and console errors.
- If the user script breaks, don't add workarounds in our code: report the issue and let its maintainers decide.

## Git and deployment
- Never commit, push, or run `deploy-*` scripts. Leave changes in the working tree for me to review until I explicitly ask you to.

## Before finishing any task
- In `docs/refactoring-plan.md`, mark every item you fully implemented as `[completed]` (or `[in progress]` if partially done).
