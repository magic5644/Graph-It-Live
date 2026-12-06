namespace D
{
#if SOMETHING
    public class X { }
#else
    public class X { }
#endif
#if FALSE
    public class OnlyInactive { }
#endif
}
