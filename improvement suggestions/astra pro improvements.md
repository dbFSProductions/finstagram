# Feed and reader improvements

Finstagram promises a feed you can finish. The highest-value change is to let someone finish that feed over several visits, even when a newer one is ready.

## 1. Resume the current feed

Keep the current edition and the last visible post in the browser. If someone leaves halfway through an edition and a new one arrives, offer **Continue where you left off** and **Start new feed**. Keep the unfinished edition available until they choose: remembering a scroll position alone won't help once the posts have rotated out. Feed history records which posts were served, so it can't tell where an individual reader stopped.

## 2. Make the ending match the promise

Show the number of core posts separately from wildcards and practice cards: for example, **40 posts + 2 extras**. At the end of a filtered topic, say **You've finished Guitar Effects** and offer **Back to all posts**. Reserve **You're all caught up** for the full feed, and make refresh a secondary action there so stopping feels natural.

## 3. Give podcasts a visible Play button

In [`renderPost`](../public/app.js), show the audio control whenever a post has audio. Currently the player is inside the expanded caption, but only long summaries get a **more** button. A podcast with a short or missing summary should be just as easy to play as one with a long description.

## 4. Let search include Saved

Add a **This feed / Saved** switch to search. Bookmarks survive a refresh, but search currently covers only the active feed. Open a saved result directly in the reader so someone can find and read an older bookmark without jumping to a post that is no longer on Home.

## 5. Make the reader action recognizable

Replace the speech bubble with a book icon and a visible **Read** label. Both the bubble and the ellipsis currently open the reader, though they suggest comments and a menu. A labeled action makes it clear how to read an article inside Finstagram.

## Suggested release order

Ship the podcast control and **Read** label first: both are small, independent changes to the post template. Make resumable editions the next feature, since they address the biggest gap in the finite-feed experience.
