| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.2 | 8.3 | 25.8 | 50 | 1.7 / 0.1 / 2.2 / 2.2 |  |
| fanout-1000x100: deliveries | 1 | 100018 (100018..100018) | 8.8 | 14.9 | 32.2 | 77 | 1.7 / 0.1 / 2.2 / 2.2 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
