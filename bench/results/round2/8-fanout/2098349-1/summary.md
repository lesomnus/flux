| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.4 | 9.6 | 44.6 | 80 | 1.7 / 0.1 / 2.1 / 2.4 |  |
| fanout-1000x100: deliveries | 1 | 100043 (100043..100043) | 9.0 | 16.1 | 46.9 | 143 | 1.7 / 0.1 / 2.1 / 2.4 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
