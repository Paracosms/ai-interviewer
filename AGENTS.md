# Keeping fixes from regressing

Before changing behavior, check [CHANGELOG.md](CHANGELOG.md) for the symptom and any previous rollback. Read the linked tests and preserve the scenarios they cover.

When addressing a reported issue, update the changelog in the same change. Follow [Adding an entry](CHANGELOG.md#adding-an-entry). Use Unreleased until the version is known. If a symptom returns, link the earlier entry and document what the previous fix missed.

Add or extend a regression test that reproduces the issue when feasible. If it requires a live interview or browser, record a short manual check and what remains unverified. Keep private transcripts, session logs, screenshots and chat identifiers out of committed examples.
