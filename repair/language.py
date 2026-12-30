"""Guesses the language of a text from its most common words."""
import collections
import re

COMMON_WORDS = {
    'nl': 'de het een en van is dat op te voor met niet zijn je aan ook als naar wordt',
    'en': 'the and of to is that for with not are you on as it this from be',
    'de': 'der die das und ist nicht ein eine mit von den zu auf für sich auch wird',
    'fr': 'le la les et des est une dans pour que qui sur pas avec du au sont',
}


def guess(text, least=5, lead=1.3):
    """The language code, or None. It needs `least` common words, and `lead` times as many as the next language."""
    words = collections.Counter(re.findall(r'[^\W\d_]+', text.lower()))
    scores = sorted(((sum(words[w] for w in common.split()), lang) for lang, common in COMMON_WORDS.items()), reverse=True)
    (best, lang), (second, _) = scores[:2]
    return lang if best >= least and best > lead * second else None
