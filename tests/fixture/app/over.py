import typing as t


@t.overload
def pick(items: list[int]) -> int: ...
@t.overload
def pick(items: list[str]) -> str: ...
def pick(items):
    return items[0]
