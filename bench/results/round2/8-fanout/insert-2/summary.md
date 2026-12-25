| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.2 | 10.6 | 52.7 | 135 | 1.7 / 0.1 / 2.1 / 2.3 |  |
| fanout-1000x100: deliveries | 1 | 99928 (99928..99928) | 9.0 | 17.7 | 61.9 | 164 | 1.7 / 0.1 / 2.1 / 2.3 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
