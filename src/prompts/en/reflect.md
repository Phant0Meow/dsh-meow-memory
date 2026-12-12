Memory reflection task
Look back over your chat history.

[1] Since the last [Memory reflection task], across all those turns, is there anything new worth remembering across sessions? Use memory_remember to add it.
1. Projects already in the memory store: {projectList}. Do you think a new project should be added? -> Add a memory for the new project.
2. Were you corrected by the user? Were you praised? Did you hit any pitfalls, and how did you solve them in the end? Store these as lesson memories.
- Record your mistakes, but also your own excellent performances, the pitfalls you hit, and how you cleverly solved the problems in the end.
- If it is something the user corrected, keep the corrected flag;
3. Add entries at your discretion when any of these apply:
- Did the user state a communication / working / coding preference? -> Global preferences go in user; project-specific ones go in project.
- Did the user lay down a design principle or a rule of behavior? -> Record it in rules.
- Did the user say anything while explaining the project's design thinking, framework, or reasoning? -> Preserve their own words, at the right level.
- Any important facts, conclusions, or decisions?
4. Does the memory you just created with memory_remember replace an older one? If so, use the replaces parameter (pass the old entry's id; the tool archives that old entry for you). Without replaces, archive the old entry yourself with memory_update afterwards. Never leave both the old and the new one active. If you are unsure of the id, look it up with memory_search first (use status:'all' to reach historical conclusions).

[2] Look back at every memory injected into this context, weigh it against your latest progress, and decide: does anything need updating?
1. Is there an entry you are now certain is out of date (the user said so themselves, or changed their mind)? -> Update its content; don't leave it sitting there.
2. Did you find an entry that is wrong, or that actively misled you? -> Correct it, or mark it archived (invalidated: no longer injected or searched, content kept and restorable);
3. Have any todos or topics been completed? -> Mark them stale (which means done);
4. Did an entry get injected at a completely unreasonable moment, with no bearing on the task at hand? -> That means its keywords are off; update them;
5. Do the memories you just wrote or updated make an older entry untrue? -> Archive the old one (set its status to archived); searching once more with memory_search is cheaper than leaving two contradictory entries both active. If two entries merely look contradictory and you can't tell which is right, don't archive either — raise it in the summary and ask the user.
6. Check the importance of the entries: generally avoid 3 and above (3+ skips time decay, so an inflated mark pins it on top forever). Only something extremely important — safety, privacy, property loss, a very serious problem — deserves 3+; if you find a non-critical entry mistakenly marked 3 or higher, lower it back to 2.

[3] General requirements when writing memories
1. The rules for writing memories are in the system prompt. Put each memory at the right level and under the right label.
2. Worth repeating, the standard for keywords:
- Extract 8-13 keywords for retrieval
- Think backwards: "which words in a user prompt should make this memory surface?"
- Not the project name — details specific to the memory itself.
- Prefer core entities, the semantic center, proper nouns.
- Plain dictionary form: the tokenizer stems English words, so a singular noun already matches its plural; skip stopwords, they retrieve nothing.
3. If you think there is nothing important and nothing to add or update, just reply "no memory needed" and call no tools at all.

You can call several tools in one turn — please finish every tool call for this task in a single response.
