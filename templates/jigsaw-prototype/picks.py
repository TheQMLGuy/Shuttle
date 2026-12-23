"""Friend's picks, as a cast of characters: run `python picks.py` and the dev view opens in your browser."""
import picks_engine as engine
from devview import about, cast, chapter, expose, serve, step

expose(engine.recommend)
expose(engine.films)

# ----- the cast: who is who, and what each one is for in the whole -----
cast(engine.Matchmaker, "#E0813C", "runs the whole job")
cast(engine.Taste, "#3E9E7A", "your friend's taste, as tally marks")
cast(engine.Film, "#3B72C0", "a candidate to watch")

about(engine.Matchmaker,
      "The matchmaker is the one the screen talks to, and the only one who sees the whole job through. "
      "Think of a matchmaking agency: you walk in and say what your friend enjoyed; the agent pulls the "
      "candidates' files, writes up your friend's preferences on a card, compares every candidate with that "
      "card, and hands you the best few. Here the agent is orange figure #1, and the candidates' files are the "
      "twelve films it keeps.")
about(engine.Taste,
      "A taste card is your friend's preferences written down as tally marks: one mark for each genre of each "
      "film they liked. Liking Arrival (sci-fi, drama, mystery) and Knives Out (mystery, comedy, crime) gives "
      "mystery 2 marks and the others 1 each. A new card is made every time you press Recommend, which is why "
      "the green figure's number goes up: #1, then #2, then #3. The card can do one thing: tell how close any "
      "film is to it.")
about(engine.Film,
      "A film is a candidate. It only knows two things, its title and its genres, and it never does anything "
      "itself: the others look at it. All twelve wear blue, because they are the same kind of thing, and each "
      "has its own number, because each is a different film: Arrival is #1, Interstellar #2, and so on.")

about(engine.Matchmaker.recommend,
      "The whole job, start to end. Given the titles your friend liked, it (1) picks out those films, (2) has "
      "a taste card made from them, (3) hands every film your friend has not seen to the card and writes down "
      "the score it gets back, and (4) sorts the scores high to low and keeps the top three. Like an agent's "
      "checklist, everything else happens because this piece asks for it.")
about(engine.Matchmaker.__init__,
      "How the matchmaker starts its day: it is given the list of films and keeps it. This happens once, when "
      "the engine starts, so there is only one matchmaker (#1) however often you press Recommend.")
about(engine.Taste.__init__,
      "Making the taste card: for every liked film, one tally mark per genre. Example: Arrival and Knives Out "
      "give {mystery: 2, sci-fi: 1, drama: 1, comedy: 1, crime: 1}. Like counting votes, the genres that "
      "come up again and again end up with the most marks, and they matter most later.")
about(engine.Taste.closeness,
      "How close one film is to the taste, from 0 to 1. It adds up the marks of the film's genres (the "
      "overlap), then divides by the size of the taste and the size of the film, so a film does not win just "
      "by having many genres. Example: Gone Girl (mystery, drama, crime) against the taste above: overlap = "
      "2 + 1 + 1 = 4; the taste's size is √(2² + 1 + 1 + 1 + 1) = √8 ≈ 2.83; the film's size is √3 ≈ 1.73; "
      "so 4 ÷ (2.83 × 1.73) ≈ 0.82. Analogy: two shopping lists compared by how many items they share, "
      "fairly, whatever their lengths. Mathematicians call this cosine similarity.")
about(engine.Film.__init__,
      "How a film is made: a title and a set of genres. All twelve are made when the engine starts.")
about(engine.recommend,
      "The door between the screen and the engine: when you press Recommend, the screen asks for this, and it "
      "simply passes the request to the matchmaker.")
about(engine.films,
      "Another door: the screen asks for the list of films to draw the cards you tick.")
about("data:FILMS",
      "The twelve candidates, made once when the engine starts: Film #1 (Arrival) to Film #12 (Coco).")
about("data:MATCHMAKER", "The one matchmaker, made once when the engine starts, holding the twelve films.")

about((engine.Matchmaker.recommend, engine.Taste.__init__),
      "The matchmaker hands over the films your friend liked and gets a fresh taste card back. A list of "
      "films (round knob) goes in; a taste figure comes out.")
about((engine.Matchmaker.recommend, engine.Taste.closeness),
      "For every unseen film, the matchmaker hands the film (keyhole knob: one of the app's own objects) to "
      "the taste card and gets a number back (hexagon knob), which it writes down next to the title.")

about("app:films", "The candidates, drawn as cards. Ticking one only marks it on the screen; nothing is asked of the engine yet.")
about("app:recommend", "Pressing this is what starts the whole chain: the screen asks the engine for suggestions for the ticked films.")
about("app:results", "Where the matchmaker's answer is shown: the top three films and how close each is to your friend's taste.")
about("app:clear", "Unticks everything and empties the suggestions. It stays on the screen: the engine is not asked.")
about("app:count", "How many films are ticked, counted on the screen itself.")

# ----- the walkthrough: the big picture first, then the chain, then how the pieces fit -----
chapter(
    "The big picture",
    step("What this app is for",
         "Picture a friend in a video shop asking what to watch next. This app is the shop assistant who knows "
         "them: you tell it which films they liked, and it suggests the next ones. On the screen that is two "
         "steps: tick, then press Recommend. Behind the screen, three kinds of characters do the work together, "
         "and this view lets you watch them do it.",
         target="pane:screen"),
    step("How to read this view",
         "Each character is a stick figure. The colour of its clothes says what kind of character it is (all "
         "films wear blue); the number on its shirt says which one (Film #3 is The Martian). The jigsaw pieces in "
         "its hands are the things it can do. When one character asks another for something, you will see the "
         "request handed over and the answer handed back, and the code panel on the right follows along, line by "
         "line. A piece's knobs show what goes in (left) and what comes out (right); a knob's shape is the kind of "
         "thing: round for a list, square for a table, hexagon for a number, keyhole for one of the characters.",
         target="pane:stage"),
)
chapter(
    "Meet the cast",
    step("Three kinds of characters",
         "It works like a matchmaking agency. The films (blue, twelve of them) are the candidates' files. The "
         "matchmaker (orange) is the agent who does the job from start to end. The taste card (green) is the "
         "client's preferences, written down fresh each time. The agent asks the card about each file; the files "
         "never do anything themselves.",
         target="pane:cast"),
    step("The matchmaker runs the whole job", "", target=engine.Matchmaker),
    step("The taste card: made new each time", "", target=engine.Taste),
    step("The films: twelve candidates", "", target=engine.Film),
)
chapter(
    "Press Recommend: the whole chain",
    step("Tick two films",
         "Say your friend liked Arrival (sci-fi, drama, mystery) and Knives Out (mystery, comedy, crime). Press "
         "Show me to tick them. Ticking only changes the screen: none of the characters move yet.",
         target="app:films", show="tick-two"),
    step("Press Recommend and watch the stage",
         "Press Show me. The screen asks the matchmaker for suggestions and hands it the two titles. Watch the "
         "stage: the matchmaker picks out the two liked films, has a new taste card made from them, then hands the "
         "ten other films to the card one by one, and finally sorts the scores and hands the best three back to "
         "the screen. Use the slider under the stage to go back and forth.",
         target="pane:stage", show="recommend"),
    step("1. The taste is counted", "", target=engine.Taste.__init__),
    step("2. Every unseen film meets the taste", "", target=engine.Taste.closeness),
    step("3. The best three come back", "", target=engine.Matchmaker.recommend),
)
chapter(
    "How the pieces fit",
    step("Why the pieces lock together",
         "The pieces on the right are the action you just watched, locked together. The matchmaker's recommend "
         "takes a list of titles (round socket) and gives back a list of suggestions (round tab). Inside it, a "
         "list of films (round) goes into making the taste card, and the card's closeness takes a film (keyhole) "
         "and gives back a number (hexagon) that the matchmaker collects. Like Lego, the shapes make wrong "
         "combinations impossible to build: a number can never go where a list of films is needed.",
         target="pane:puzzle"),
    step("The matchmaker and the taste card", "", target=(engine.Matchmaker.recommend, engine.Taste.closeness)),
)
chapter(
    "Try it yourself",
    step("Change the taste",
         "Press Show me to tick two family films instead, then press Recommend on the screen. The taste card now "
         "has family and comedy marks, so Coco and Paddington-like films move to the top. Change the ticks and "
         "watch which films get which scores; hover any figure or piece to read about it.",
         target="app:films", show="tick-family"),
)

if __name__ == "__main__":
    serve("picks_app.html", modules=["picks_engine"], title="Friend's picks")
