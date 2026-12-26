#include <math.h>
#include <stddef.h>

// The reference scorer applies math.erf to each input as a double.
// Keep libm's rounding, but move the loop out of the Python interpreter.
void emx_erf(double *values, size_t count) {
    for (size_t i = 0; i < count; ++i) {
        values[i] = erf(values[i]);
    }
}
