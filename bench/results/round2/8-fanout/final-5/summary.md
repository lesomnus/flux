| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.0 | 4.3 | 10.1 | 41 | 1.7 / 0.1 / 2.1 / 1.6 |  |
| fanout-1000x100: deliveries | 1 | 100021 (100021..100021) | 7.5 | 10.5 | 18.5 | 54 | 1.7 / 0.1 / 2.1 / 1.6 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
