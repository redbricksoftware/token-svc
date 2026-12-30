# Contributing

Thank you for helping. Bug reports, fixes, documentation and new ideas are all welcome.

## Before you start

- **Found a security problem?** Do not open an issue or a pull request. Follow [SECURITY.md](SECURITY.md).
- **Small fix?** Send a pull request straight away.
- **Larger change or a new feature?** [Open an issue](https://github.com/redbricksoftware/token-svc/issues) first, so that we can agree on the approach before you put work into it.

## Set up and check your change

Use Node.js 26. Fork the repository, make a branch from `main`, and run:

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

These are the checks to run before you open the pull request.

## Pull requests

- Keep each pull request to one subject, and say what it changes and why.
- Add a test that fails without your change, when the change can be tested.
- Update the README when behaviour or settings change.
- Some tests need Postgres, Redis or Docker. The README says which. If you cannot run them, say so in the pull request; say which ones you left out.
- Never commit real keys, passwords or customer data. Use invented values in tests.
- CI may wait for a maintainer to approve it on your first pull request.

## License of your contribution

By sending a contribution you agree that it is licensed under the [MIT License](LICENSE) of this repository, and you confirm that you have the right to submit it.
