### Changed

- The plugin now signs in to the service with a signature of the account's key and uses a short-lived access token for its requests. With a service that does not offer sign-in it works as before.
- While the service cannot be reached or refuses the sign-in, automatic memory waits and does not call your model.
