| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 5.8 | 16.7 | 48.0 | 78 | 1.7 / 0.1 / 2.1 / 2.7 |  |
| fanout-1000x100: deliveries | 1 | 100008 (100008..100008) | 11.6 | 23.3 | 52.7 | 121 | 1.7 / 0.1 / 2.1 / 2.7 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
