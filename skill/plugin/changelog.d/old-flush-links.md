### Fixed

- **Old flush files: no rights change through a link** (part of #1025). A folder reached through a linked workspace or `.totalreclaw` folder is left as it is, and the gateway log says that it was left readable. A warning about a failed rights change now names the folder. Without `HOME` in the environment, the plugin now looks for the files in the home folder of the account.
