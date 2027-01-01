"""Order service."""
from typing import overload

from .base import Base
from .util import price as compute_price


class Service(Base):
    def __init__(self, repo: "Repo"):
        self.repo = repo

    def order(self, items):
        total = compute_price(items)
        self.save()
        self.repo.insert(total)
        items.append(total)
        return total


class Repo:
    def insert(self, row):
        return fact(row)


def fact(n):
    return 1 if n < 2 else n * fact(n - 1)
