| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.3 | 8.7 | 26.3 | 61 | 1.7 / 0.1 / 2.2 / 2.1 |  |
| fanout-1000x100: deliveries | 1 | 100017 (100017..100017) | 8.5 | 14.7 | 32.6 | 104 | 1.7 / 0.1 / 2.2 / 2.1 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
