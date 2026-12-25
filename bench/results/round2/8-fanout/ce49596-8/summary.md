| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 5.4 | 13.8 | 33.6 | 60 | 1.7 / 0.1 / 2.1 / 2.7 |  |
| fanout-1000x100: deliveries | 1 | 100295 (100295..100295) | 11.2 | 22.2 | 44.3 | 125 | 1.7 / 0.1 / 2.1 / 2.7 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
