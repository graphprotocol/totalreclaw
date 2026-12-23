### Fixed

- **Old flush files: no rights change through a link** (part of #1025). A folder reached through a linked `.totalreclaw` or `workspace-*` entry is named in the gateway log and left as it is. A warning about a failed rights change now names the folder. Without `HOME` in the environment, the plugin now looks for the files in the home folder of the account.
