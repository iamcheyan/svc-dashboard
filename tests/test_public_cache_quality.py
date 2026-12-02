import unittest

from svcdash.magpie import public_cache_worth_keeping


class PublicCacheQualityTest(unittest.TestCase):
    def test_empty_public_caches_are_not_written(self):
        self.assertFalse(public_cache_worth_keeping('usage-today', {'calls': None, 'series': []}))
        self.assertFalse(public_cache_worth_keeping('usage-today', {'calls': 0, 'series': []}))
        self.assertTrue(public_cache_worth_keeping('usage-today', {'calls': 3, 'series': []}))
        self.assertFalse(public_cache_worth_keeping('routing', {'groups': [], 'models': [], 'pools': []}))
        self.assertTrue(public_cache_worth_keeping('routing', {'models': [{'id': 'x'}]}))
        self.assertFalse(public_cache_worth_keeping('providers', {'providers': []}))
        self.assertTrue(public_cache_worth_keeping('providers', {'providers': [{'id': 'x'}]}))
        self.assertFalse(public_cache_worth_keeping('usage-today', None))
