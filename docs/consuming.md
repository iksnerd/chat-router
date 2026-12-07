# Installing it in an app

[← Back to the README](../README.md)

The repo is private and ships TypeScript source. There is no build step and no registry.

## Install

```sh
npm install "@iksnerd/chat-router@github:iksnerd/chat-router#v0.1.1"
```

Use this form, with the package name and the tag, both when you add it and when you change the tag. If you edit only the tag in `package.json`, npm keeps the commit in the lockfile and installs the old code. Check that the `resolved` line in `package-lock.json` ends in the commit of the tag you want.

`ai` is a peer dependency. Install the AI SDK provider packages you pass to the router (`@ai-sdk/google`, `@ai-sdk/groq` and so on) in the app. This package does not depend on them.

## Access

npm fetches the package over SSH (`git+ssh://git@github.com/...`), so the machine needs a GitHub key that can read `iksnerd/chat-router`.

CI and Docker have no such key. Give them a token with read access to this repo only, and rewrite the SSH URL for the install step. The two apps do it like this:

- **GitHub Actions** (`chat-scaffold`): the repo secret `CHAT_ROUTER_TOKEN`. The workflow runs `git config --global url."https://x-access-token:<token>@github.com/".insteadOf "ssh://git@github.com/"` before `npm ci`. `GITHUB_TOKEN` cannot do this, because it only reads the current repo.
- **Docker** (`grep-graph`): the BuildKit secret `github_token`. The URL rewrite is set with `GIT_CONFIG_*` variables on the `npm ci` command only, so the token never reaches an image layer. Build with `--secret id=github_token,env=GITHUB_TOKEN`.

Never put the token in a file, an `ARG` or an `ENV`.

## Next.js

Add the package to `transpilePackages`, because Next must compile its TypeScript:

```ts
// next.config.ts
const config = { transpilePackages: ["@iksnerd/chat-router"] };
export default config;
```

## Compiler settings

The app's TypeScript settings apply to this source, because it is compiled as part of the app. `skipLibCheck` does not cover `.ts` files. So `src/` has to pass under the strictest settings an app uses. It is checked with `noUncheckedIndexedAccess` on. `v0.1.0` was not, and it failed an app that has the option on. If you turn on a stricter option in an app, check this package first.

## Releasing

1. Change the code and run `npm run check`.
2. Bump `version` in `package.json` and commit.
3. Tag it (`git tag v0.1.2`) and push the branch and the tag.
4. In each app, run the install command above with the new tag and run the app's own checks.

Do not move a tag after an app has pinned it. Publish a new one.
