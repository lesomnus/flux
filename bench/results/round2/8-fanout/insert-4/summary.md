| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.2 | 7.5 | 22.7 | 36 | 1.7 / 0.1 / 2.2 / 2.0 |  |
| fanout-1000x100: deliveries | 1 | 100067 (100067..100067) | 8.5 | 13.5 | 28.2 | 59 | 1.7 / 0.1 / 2.2 / 2.0 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
