### Fixed

- **An incomplete background import is told to you (#1064).** Hermes says that the import is not complete and how to continue, also when it broke partway, until the agent has checked its status or a later import of the same source has started.
- **A memory you confirmed with a yes is not left to automatic extraction** after a forget question; that path could drop it.
- **A notice about a memory that could not be removed is told once** when two turns run at the same time.
- **The forget check of sentence parts leaves time for the later checks** and skips its local embeddings when no question can follow. It can use the judge calls the cycle has left, so a cycle can make up to 16 judge calls. With a slow model (4 seconds or more per answer) fewer of these questions get an answer; such a fact is stored and counted in the log.
