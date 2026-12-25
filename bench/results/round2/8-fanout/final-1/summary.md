| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.2 | 7.1 | 20.7 | 36 | 1.7 / 0.1 / 2.2 / 2.4 |  |
| fanout-1000x100: deliveries | 1 | 99970 (99970..99970) | 8.7 | 13.6 | 27.4 | 75 | 1.7 / 0.1 / 2.2 / 2.4 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
