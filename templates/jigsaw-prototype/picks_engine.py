"""Friend's picks: suggest what a friend should watch next, from the films they liked.

A matchmaker puts friends and films together. It turns the films your friend liked into a taste (how much
of each genre they enjoy), then lets every film they have not seen meet that taste: the closer a film is
to it, the higher it scores. The best few are the suggestions."""
import math


class Film:
    """One film your friend could watch: its title and its genres."""

    def __init__(self, title: str, genres: set):
        self.title = title
        self.genres = genres


class Taste:
    """What your friend likes, as a count per genre, built from the films they liked."""

    def __init__(self, liked: list):
        self.counts = {}
        for film in liked:
            for genre in film.genres:
                self.counts[genre] = self.counts.get(genre, 0) + 1

    def closeness(self, film: Film) -> float:
        """How close a film is to this taste: 0 when it shares nothing with it, 1 when it is exactly it."""
        overlap = sum(self.counts.get(genre, 0) for genre in film.genres)
        if overlap == 0:
            return 0.0
        taste_size = math.sqrt(sum(count * count for count in self.counts.values()))
        film_size = math.sqrt(len(film.genres))
        return overlap / (taste_size * film_size)


class Matchmaker:
    """Puts a friend and films together: builds the friend's taste, scores every unseen film, keeps the best."""

    def __init__(self, films: list):
        self.films = films

    def recommend(self, liked_titles: list, how_many: int = 3) -> list:
        """The unseen films closest to the friend's taste, best first, with their scores."""
        liked = [film for film in self.films if film.title in liked_titles]
        taste = Taste(liked)
        scored = []
        for film in self.films:
            if film.title in liked_titles:
                continue
            scored.append((taste.closeness(film), film.title))
        scored.sort(reverse=True)
        return [(title, round(score, 3)) for score, title in scored[:how_many] if score > 0]


FILMS = [
    Film("Arrival", {"sci-fi", "drama", "mystery"}),
    Film("Interstellar", {"sci-fi", "drama", "adventure"}),
    Film("The Martian", {"sci-fi", "adventure", "comedy"}),
    Film("Knives Out", {"mystery", "comedy", "crime"}),
    Film("Gone Girl", {"mystery", "drama", "crime"}),
    Film("Paddington 2", {"comedy", "family", "adventure"}),
    Film("Inside Out", {"family", "comedy", "drama"}),
    Film("Zodiac", {"crime", "mystery", "drama"}),
    Film("Dune", {"sci-fi", "adventure", "drama"}),
    Film("Hot Fuzz", {"comedy", "crime", "action"}),
    Film("Mad Max: Fury Road", {"action", "adventure", "sci-fi"}),
    Film("Coco", {"family", "adventure", "drama"}),
]
MATCHMAKER = Matchmaker(FILMS)


def films() -> list:
    """The films the screen shows: each title with its genres."""
    return [(film.title, sorted(film.genres)) for film in FILMS]


def recommend(liked_titles: list) -> list:
    """What the screen asks for when you press Recommend: the matchmaker's suggestions."""
    return MATCHMAKER.recommend(liked_titles)
