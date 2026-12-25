| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.0 | 5.3 | 18.7 | 32 | 1.7 / 0.1 / 2.1 / 1.4 |  |
| fanout-1000x100: deliveries | 1 | 100032 (100032..100032) | 7.5 | 11.4 | 26.2 | 61 | 1.7 / 0.1 / 2.1 / 1.4 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
