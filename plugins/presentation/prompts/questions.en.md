{{VIEW}}
This is a goal tree distilled from an agent's run log (trace).
We are now designing the content of the node detail panel in the front end, so that a reader who opens it understands within 30 seconds what happened locally in this node.
Reader profile:
An end business reader / ordinary observer. Not an engineer debugging the code, and not a reviewer looking for the agent's faults.
Viewport constraint (extremely important):
Focus only on the inside of the current node. Do not list questions of these kinds:
Do not compare across nodes or ask about causes and effects before and after;
Do not review whether the actions were split sensibly;
Do not dig into boundary contradictions or debugging-level decisions;
The reader will not read the trace itself, so do not ask questions that only come up after reading the trace or the materials.
Task:
Following the reader's flow of reading, list the few core factual questions the reader most wants to see answered directly when opening this node's panel.
For the node “{{NODE}}”, which questions will the reader want answered after opening it?
