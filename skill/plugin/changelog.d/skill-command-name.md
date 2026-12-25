### Fixed

- In a chat channel such as Telegram, `/totalreclaw status` and the other `/totalreclaw` commands went to the model, not to the plugin: the plugin's skill asked for a command of the same name. The skill no longer makes a command. The model still sees it.
