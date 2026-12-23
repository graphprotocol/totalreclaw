### Fixed

- **A refused conversation no longer holds up the waiting ones (#1098).** When the model refuses or answers nothing for one waiting conversation, the run goes on with the next one and stops after three in a row. A conversation refused in three runs in which another one worked is dropped, and you are told once.
- **A turn that no model read is kept (#1098).** In a running session, a refused call or an empty answer is now handled like an outage: the turns are tried twice more and then wait in the queue. So a save that was left to automatic extraction is not lost when the model stops working. "Extraction works" now means that a model answered.
