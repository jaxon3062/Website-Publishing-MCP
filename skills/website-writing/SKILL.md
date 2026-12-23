---
name: website-writing
description: Writes and revises articles for Jason's personal website in his own voice, together with him. Use for any project post, blog post or demo write-up that will be published through Personal Website Publish MCP, including small edits to a published article. Not for academic papers, READMEs or the CV.
---

# Writing for Jason's website

The reader is an engineer or a hiring manager with about two minutes. They should learn why the work exists, how it works, and what was thought through.

## Order of the article

1. **Why I built it.** The situation, the need, then the thing that was built. State the needs as a short numbered list.
2. **How it works.** Answer those needs in the same order, about one paragraph each. Start with an overview and a figure.
3. **Engineering concerns** (safety, failure, cost, etc.). One paragraph per concern.
4. **What it still cannot do.** One sentence that links back to the needs, then a numbered list of real limits.

Leave out anything that does not serve a need, a concern or a limit. Adapt the headings to the topic, and keep them short and plain ("What should be safe", not "Security architecture").

## Voice

- **First person for the subjective parts:** motivation, needs, wishes and personal choices. "I want my articles to carry more than text." "So I only connect the apps I trust."
- **Third person for the objective parts:** how it works, how it fails, what it cannot do. Name the part that acts ("the server refuses it") or use a neutral passive ("these two logins are kept separate"). Call the person using the system "the author" or "the user", not "you", in the text and in figures.
- One paragraph may hold both: open with the need in first person, then explain the solution in third person.
- Plain and direct. No marketing words, no slogans. A short friendly aside in parentheses is welcome now and then: "(Figures 1 and 2 are both built in this way!)"

## Paragraphs

Follow the reasoning in the order it happened: **need or problem → reason → decision → consequence.**

> To co-author an article, the author and the agent need to edit the same text. The first version stored each article as a JSON file, which is easy for agents but hard for humans, since every paragraph is a string inside a data structure. So the format was changed to an ordinary folder, which holds a Markdown file with its images and demos beside it.

- The first sentence gives the need or concern. The last gives the result for the reader.
- Connect sentences with plain phrases that name the real relation, and vary them:
  - reason: "since", "because"
  - result: "so", "thus", "hence", "therefore", "to avoid this"
  - contrast: "however", "although", "despite", "while", "instead of"
  - addition: "besides", "also", "in addition"
  - same time, or the other side of a topic: "meanwhile", "at the same time"
  - restating a hard point more simply: "in other words", "that is"
- Use one only where the relation exists. Most sentences need none, and two in a row should not open the same way.
- Put examples and parts in parentheses: "(the code, the result, and the history behind each decision)".
- Explain a term when it first appears, in a few words.
- Make every conclusion concrete. "So only one set of rules is maintained" is too vague: say which rules, where they are kept, and what happens when they change.
- Explain a thing once. Later sections point back to it or to its figure.

## Figures

- Use a figure for how parts interact or connect. Introduce it in the text before it appears, and say what it shows.
- Prefer an interactive figure whose steps highlight the parts involved. It must also make sense without a click, work by keyboard, and fit a phone.
- Use the same names in the figure and the text. The caption says what is shown and what is left out.

## Honesty

- Check every claim against the code or the results. Never invent a motivation, a result or a user. Ask Jason for the real reason, or mark a guess for him to confirm.
- State limits plainly, including what has not been tested.
- If AI agents did part of the work, say so in the `role` field. It does not need a paragraph.

## Working with Jason

1. Agree on the points and the order first. Ask why he built it, since that cannot be found in the code.
2. Let him write or correct the first section. It sets the tone for the rest.
3. Go one section at a time. Read his latest version before writing the next section, and learn from what he changed.
4. Do not touch the file while he is editing, and never undo his wording. List slips in his text and fix them once he agrees.
5. After each change, refresh the private preview and look at the figures.
6. Publish only when he says to publish that version.

## Before publishing

- [ ] The needs in section 1 are answered in section 2, in the same order
- [ ] "I" appears only in subjective sentences
- [ ] Every "so" sentence says something concrete
- [ ] Nothing is explained twice
- [ ] Figures match the text and fit a phone
- [ ] Claims are checked, and guesses about motivation are confirmed

The first article in this style is `projects/personal-web-publish`. Open it to see the full voice.
