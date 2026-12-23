### Fixed

- **The forget check by sentence parts no longer uses up the judge calls of the other checks (#1045).** The questions about parts come after all other forget questions, the closest parts first, with a small limit of their own (4 per extraction), and none is started when less than 8 seconds of the extraction's judge time are left. The log says how many facts got no such question. Known limits: a fact that got no question about its parts is stored.
