| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.1 | 6.0 | 21.2 | 35 | 1.7 / 0.1 / 2.2 / 1.9 |  |
| fanout-1000x100: deliveries | 1 | 100032 (100032..100032) | 8.1 | 12.4 | 28.0 | 65 | 1.7 / 0.1 / 2.2 / 1.9 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
