### Added

- `totalreclaw_import` reads TotalReclaw's own export files (managed service). Every plan, within the monthly limit. The first call previews and writes nothing; forgotten memories are never imported, and sensitive ones only when you name them.
- A long import goes on in the background after the tool has answered; calling `totalreclaw_import` with no arguments gives the progress and the end, and with `stop: true` it stops after the batch being sent.
- The file is named by its `path` only. An import looks at what is stored only 60 seconds after the last one sent anything.
- A memory that is too long to be stored is counted as such, also in the preview, and hands nothing over to a copy of it. An import that cannot go on says why.
