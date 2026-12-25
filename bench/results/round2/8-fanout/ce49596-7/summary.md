| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.5 | 11.7 | 39.3 | 64 | 1.7 / 0.1 / 2.1 / 2.4 |  |
| fanout-1000x100: deliveries | 1 | 99992 (99992..99992) | 9.0 | 18.5 | 49.5 | 107 | 1.7 / 0.1 / 2.1 / 2.4 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
