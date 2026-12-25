| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.3 | 8.7 | 25.4 | 35 | 1.7 / 0.1 / 2.1 / 2.2 |  |
| fanout-1000x100: deliveries | 1 | 99994 (99994..99994) | 9.0 | 15.0 | 30.1 | 76 | 1.7 / 0.1 / 2.1 / 2.2 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
