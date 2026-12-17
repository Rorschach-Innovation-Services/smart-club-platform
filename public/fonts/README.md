# Self-hosted fonts

The results-posts templates use these fonts (see `docs/guides/result-post-templates.md`). They
are served from here, not from Google Fonts, so the PNG export can embed them in the image.

| Folder              | Files                                                  | Source package                         | Licence                               |
| ------------------- | ------------------------------------------------------ | -------------------------------------- | ------------------------------------- |
| `montserrat/`       | `montserrat-latin-{400,500,600,700,800,900}-normal.woff2` | `@fontsource/montserrat` 5.3.1         | SIL Open Font License 1.1 (`OFL.txt`) |
| `permanent-marker/` | `permanent-marker-latin-400-normal.woff2`              | `@fontsource/permanent-marker` 5.3.1   | Apache License 2.0 (`LICENSE.txt`)    |

Each `.woff2` file is a byte-identical copy of the file of the same name in the package's
`files/` folder, and each licence file is the package's `LICENSE`. The packages are not
dependencies of this repo. To update a font, download the package version you want (for
example `npm pack @fontsource/montserrat@<version>`), copy the files over, and update this
table.
