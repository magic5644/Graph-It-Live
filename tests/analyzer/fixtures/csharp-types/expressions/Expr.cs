namespace E
{
    public class Expr
    {
        object a = typeof(Typeof);
        string b = nameof(Nameof);
        void M(object x)
        {
            var c = x is IsType;
            var d = x is not IsNot;
            if (x is IsDecl isDecl) { }
            switch (x) { case CaseDecl cd: break; }
            var e = x as AsType;
            var f = (CastType)x;
            var g = default(DefaultType);
            try { } catch (CatchType ex) { }
            foreach (ForeachType item in new object[0]) { }
            Take(out OutType o);
            (TupleType, int) tuple = default;
            ArrayType[] arr;
            var na = new NewArray[3];
            NullableType? nullable;
            System.Func<object, object> fn = (LambdaParam p) => p;
            var obj = new NewObj();
            TargetNew target = new();
            StaticAccess.Do();
        }
        void Take(out OutType o) { o = null; }
        FieldType field;
        PropType Prop { get; set; }
        public event System.EventHandler<EventType> Raised;
        public static void Ext(this ThisReceiver r) { }
        public static DelegateRet operator +(OperatorType a, OperatorType b) => null;
        public delegate DelegateRet Callback(DelegateParam p);
    }
    public record RecordHolder(RecordParam Value);
}
