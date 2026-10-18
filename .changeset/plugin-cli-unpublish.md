---
"@emdash-cms/plugin-cli": minor
---

Adds `emdash-plugin unpublish`, which removes a package from the plugin registry.

Run it from the plugin directory, or pass the package slug as an argument. The command shows what it would delete and deletes it only when you pass `--yes`:

```sh
emdash-plugin unpublish --yes
```

Sites that installed the plugin keep their copy. Published version numbers stay used, so a later re-publish needs a new version. If the package used delegated releases, run `emdash-plugin profile setup` again after re-publishing.
