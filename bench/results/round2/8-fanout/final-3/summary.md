| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.2 | 9.5 | 36.4 | 71 | 1.7 / 0.1 / 2.1 / 2.1 |  |
| fanout-1000x100: deliveries | 1 | 100037 (100037..100037) | 8.4 | 16.2 | 45.1 | 146 | 1.7 / 0.1 / 2.1 / 2.1 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
