"""The recommender's reasoning, with no window: the films your friend likes become a taste profile
(how much of each genre they have), and every film they have not seen is scored by how close its genres
are to that taste."""
import math

FILMS = [
    ("Arrival", {"sci-fi", "drama", "mystery"}),
    ("Interstellar", {"sci-fi", "drama", "adventure"}),
    ("The Martian", {"sci-fi", "adventure", "comedy"}),
    ("Knives Out", {"mystery", "comedy", "crime"}),
    ("Gone Girl", {"mystery", "drama", "crime"}),
    ("Paddington 2", {"comedy", "family", "adventure"}),
    ("Inside Out", {"family", "comedy", "drama"}),
    ("Zodiac", {"crime", "mystery", "drama"}),
    ("Dune", {"sci-fi", "adventure", "drama"}),
    ("Hot Fuzz", {"comedy", "crime", "action"}),
    ("Mad Max: Fury Road", {"action", "adventure", "sci-fi"}),
    ("Coco", {"family", "adventure", "drama"}),
]
GENRES_OF = dict(FILMS)


def taste_profile(liked):
    """How many of the liked films have each genre: {genre: count}."""
    profile = {}
    for title in liked:
        for genre in GENRES_OF[title]:
            profile[genre] = profile.get(genre, 0) + 1
    return profile


def closeness(profile, genres):
    """Cosine similarity between the taste profile and one film's genres (each genre counted once):
    1.0 when the film is exactly the taste, 0.0 when it shares nothing with it."""
    overlap = sum(profile.get(genre, 0) for genre in genres)
    if overlap == 0:
        return 0.0
    taste_size = math.sqrt(sum(count * count for count in profile.values()))
    film_size = math.sqrt(len(genres))
    return overlap / (taste_size * film_size)


def recommend(liked, how_many=3):
    """The unseen films closest to the taste, best first, with their scores."""
    profile = taste_profile(liked)
    scored = []
    for title, genres in FILMS:
        if title in liked:
            continue
        scored.append((closeness(profile, genres), title))
    scored.sort(reverse=True)
    return [(title, round(score, 3)) for score, title in scored[:how_many] if score > 0]
