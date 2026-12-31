### Fixed

- Importing an export file: the same file imported in two apps at once is stored once; at most one batch can be stored twice when both start at the same moment. When another app begins to send, the import stops and says to import the file again later.
- An import that finishes with every memory left out, for whatever reason, is reported as a success, with the counts.
