### Fixed

- **An incomplete background import is told to you (#1064).** Hermes now says that the import is not complete and how to continue, until the agent has checked its status.
- **A memory you confirmed with a yes is not left to automatic extraction** when it reads as a forget request or quotes a forgotten memory; that path would drop it.
- **A notice about a memory that could not be removed is told once** when two turns run at the same time.
- **The forget check of sentence parts leaves time for the later checks**, uses the judge calls the cycle has left (at least 4), and skips its local embeddings when no question can follow.
