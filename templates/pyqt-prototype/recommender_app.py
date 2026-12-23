"""Friend's picks: tick the films your friend liked, press Recommend, and see what to suggest next.

    python recommender_app.py          the app
    python recommender_app.py --dev    the app inside the dev view: its code on the left, every step of
                                       a recommendation on the right, the code behind anything you hover
"""
from PyQt6.QtCore import Qt
from PyQt6.QtWidgets import QHBoxLayout, QLabel, QListWidget, QListWidgetItem, QMainWindow, QPushButton, QVBoxLayout, QWidget

import recommender_engine as engine
from devview import explain, on, run, step, walkthrough


class PicksWindow(QMainWindow):
    def __init__(self):
        super().__init__()
        self.setWindowTitle("Friend's picks")

        self.films = QListWidget(objectName="films")
        for title, genres in engine.FILMS:
            item = QListWidgetItem(f"{title}   ({', '.join(sorted(genres))})")
            item.setData(Qt.ItemDataRole.UserRole, title)
            item.setFlags(item.flags() | Qt.ItemFlag.ItemIsUserCheckable)
            item.setCheckState(Qt.CheckState.Unchecked)
            self.films.addItem(item)
        self.count = QLabel("Nothing ticked yet.", objectName="count")
        self.recommend_button = QPushButton("Recommend", objectName="recommend")
        self.clear_button = QPushButton("Clear", objectName="clear")
        self.results = QListWidget(objectName="results")

        buttons = QHBoxLayout()
        buttons.addWidget(self.recommend_button)
        buttons.addWidget(self.clear_button)
        page = QVBoxLayout()
        page.addWidget(QLabel("<b>What did your friend like?</b>"))
        page.addWidget(self.films, 3)
        page.addWidget(self.count)
        page.addLayout(buttons)
        page.addWidget(QLabel("<b>Suggest next</b>"))
        page.addWidget(self.results, 2)
        body = QWidget()
        body.setLayout(page)
        self.setCentralWidget(body)
        self.resize(560, 640)

        on(self.films, "itemChanged", self.count_likes)
        on(self.recommend_button, "clicked", self.recommend)
        on(self.clear_button, "clicked", self.clear)
        explain(self.results, self.show_results)
        explain(self.count, self.count_likes)

        walkthrough(
            step("What it is for",
                 "A friend has seen some films and liked them. The app suggests what they should watch next, "
                 "by finding the unseen films whose genres are closest to the ones they liked.",
                 target="middle"),
            step("Tick what your friend liked",
                 "Each row is a film with its genres. Tick the ones your friend liked. Press Show me to tick "
                 "Arrival and Knives Out: each tick counts the likes, and the right side shows that small step.",
                 target=self.films, show=self.demo_tick),
            step("Press Recommend",
                 "Recommend works out the suggestions. Press Show me and watch the right side: the window asks "
                 "the engine to recommend, the engine builds a taste profile, scores all ten unseen films, and "
                 "the best three come back to the list below.",
                 target=self.recommend_button, show=self.recommend_button.click),
            step("The taste profile",
                 "First the engine counts how many liked films have each genre. With Arrival and Knives Out, "
                 "mystery counts twice and the other genres once: that is what your friend seems to like.",
                 target=engine.taste_profile),
            step("How close is a film?",
                 "Each unseen film gets a score from 0 to 1: how much its genres overlap the taste profile, "
                 "divided by the size of both. This is cosine similarity: 1 means exactly their taste.",
                 target=engine.closeness),
            step("The suggestions",
                 "The films are sorted by score and the top three are shown, each with how much it is like "
                 "their taste. Films with nothing in common are left out.",
                 target=self.results),
            step("Start again",
                 "Clear unticks everything and empties the suggestions. Press Show me: on the right you can see "
                 "that each untick is part of the one Clear action.",
                 target=self.clear_button, show=self.clear_button.click),
        )

    def demo_tick(self):
        """For the walkthrough: tick Arrival and Knives Out, as a person would."""
        for i in range(self.films.count()):
            if self.films.item(i).data(Qt.ItemDataRole.UserRole) in ("Arrival", "Knives Out"):
                self.films.item(i).setCheckState(Qt.CheckState.Checked)

    def liked(self):
        """The titles that are ticked."""
        return [
            self.films.item(i).data(Qt.ItemDataRole.UserRole)
            for i in range(self.films.count())
            if self.films.item(i).checkState() == Qt.CheckState.Checked
        ]

    def count_likes(self):
        n = len(self.liked())
        self.count.setText("Nothing ticked yet." if n == 0 else f"{n} film{'s' if n != 1 else ''} ticked.")

    def recommend(self):
        liked = self.liked()
        if not liked:
            self.show_results([])
            return
        self.show_results(engine.recommend(liked))

    def show_results(self, picks):
        self.results.clear()
        if not picks:
            self.results.addItem("Tick at least one film your friend liked.")
        for title, score in picks:
            self.results.addItem(f"{title}  —  {score:.0%} like their taste")

    def clear(self):
        for i in range(self.films.count()):
            self.films.item(i).setCheckState(Qt.CheckState.Unchecked)
        self.results.clear()


if __name__ == "__main__":
    run(PicksWindow, modules=[__name__, "recommender_engine"])
