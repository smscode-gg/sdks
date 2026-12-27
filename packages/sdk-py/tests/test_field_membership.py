from __future__ import annotations

import inspect
from typing import Any

import pytest

from smscode import models

ANSWERS = [
    cls
    for _, cls in inspect.getmembers(models, inspect.isclass)
    if cls.__module__ == models.__name__ and hasattr(cls, "__getitem__")
]


@pytest.mark.parametrize("cls", ANSWERS)
def test_in_says_whether_the_answer_has_the_field(cls: type) -> None:
    answer: Any = object.__new__(cls)
    object.__setattr__(answer, "raw", {"otp_message_decoded": None})

    assert "otp_message_decoded" in answer
    assert "otp_message" not in answer
